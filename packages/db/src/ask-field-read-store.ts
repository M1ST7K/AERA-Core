import { randomUUID } from 'node:crypto'
import { and, eq, gt, isNull, ne } from 'drizzle-orm'
import {
  ASK_FIELD_GRANT_MAX_DAYS,
  ASK_FIELD_PURPOSE,
  CAPABILITY_FOR_TYPE,
  isAskCanonicalFieldScope,
  type AskCanonicalField,
  type CanonicalType,
} from '@aera/domain'
import {
  auditLog,
  askFieldReadConsents,
  canonicalRecords,
  connections,
  workspaceMemberships,
  workspaces,
} from './schema'
import type { AeraDatabase } from './store'

export type AskFieldReadIdentity = {
  workspaceId: string
  connectionId: string
  canonicalType: CanonicalType
}
export type AskFieldReadGrant = AskFieldReadIdentity & {
  fields: AskCanonicalField[]
  approvedAt: string
  expiresAt: string
  revision: string
  purpose: typeof ASK_FIELD_PURPOSE
}
export type AskFieldReadResult = {
  recordId: string
  connectionId: string
  canonicalType: CanonicalType
  state: string | null
  occurredAt: string
  updatedAt: string
  fields: Partial<Record<AskCanonicalField, unknown>>
  grantRevision: string
  sourceCompletenessVerified: false
  providerTokenPermissionsVerified: false
  modelDisclosureAllowed: false
  provenance: 'stored_canonical_record'
}

const MAX_TEXT = 200
const safeText = (value: unknown): string | null =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_TEXT &&
  !/[\u0000-\u001f\u007f]/u.test(value)
    ? value
    : null
const safeNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && Number.isSafeInteger(value) && value >= 0
    ? value
    : null

/** Trusted canonical money only: never infer currencies or reinterpret floats. */
function safeMoney(amount: unknown, currency: unknown) {
  return Number.isSafeInteger(amount) &&
    typeof amount === 'number' &&
    typeof currency === 'string' &&
    /^[A-Z]{3}$/.test(currency)
    ? { amountMinor: amount, currency }
    : null
}
function safeMoneyAttribute(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const amount = value as Record<string, unknown>
  return safeMoney(amount['amountMinor'], amount['currency'])
}
function safeStage(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const stage = value as Record<string, unknown>
  const pipelineId = safeText(stage['pipelineId'])
  const stageId = safeText(stage['stageId'])
  const observedAt = safeText(stage['observedAt'])
  if (!pipelineId || !stageId || !observedAt || !Number.isFinite(Date.parse(observedAt)))
    return null
  return {
    pipelineId,
    stageId,
    observedAt,
    ...(safeText(stage['pipelineName']) ? { pipelineName: safeText(stage['pipelineName']) } : {}),
    ...(safeText(stage['stageName']) ? { stageName: safeText(stage['stageName']) } : {}),
  }
}

function selectedValue(
  field: AskCanonicalField,
  row: typeof canonicalRecords.$inferSelect,
): unknown {
  const attrs = row.attributes as Record<string, unknown>
  switch (field) {
    case 'nativeStatus':
      return safeText(row.nativeStatus)
    case 'amount':
      return safeMoney(row.amountMinor, row.amountCurrency)
    case 'expectedValue':
      return safeMoney(row.expectedValueMinor, row.expectedValueCurrency)
    case 'direction':
      return row.paymentDirection === 'incoming' || row.paymentDirection === 'refund'
        ? row.paymentDirection
        : null
    case 'confirmed':
      return typeof row.paymentConfirmed === 'boolean' ? row.paymentConfirmed : null
    case 'spend':
    case 'conversionValue':
      return safeMoneyAttribute(attrs[field])
    case 'funnelStage':
      return safeStage(attrs[field])
    case 'impressions':
    case 'clicks':
    case 'conversions':
    case 'sessions':
    case 'activeUsers':
    case 'engagedSessions':
    case 'views':
    case 'addToCarts':
    case 'checkouts':
    case 'transactions':
    case 'eventCount':
      return safeNumber(attrs[field])
    case 'closedWithoutReply':
      return typeof attrs[field] === 'boolean' ? attrs[field] : null
    case 'messageDirection':
      return attrs[field] === 'incoming' || attrs[field] === 'outgoing' ? attrs[field] : null
    case 'channel':
      return attrs[field] === 'email' ? attrs[field] : null
    case 'displayLabel':
    case 'campaignName':
    case 'campaignId':
    case 'adAccountId':
    case 'adGroupId':
    case 'adId':
    case 'eventType':
      return safeText(attrs[field])
  }
}

/**
 * Separate from provider archive read consent. Owner-authorized stored-field
 * inspection is first-party ONLY; it never confers LLM, MCP, provider write or
 * fresh provider GET privileges. Every read checks grant BEFORE and AFTER.
 */
export class DrizzleAskFieldReadStore {
  constructor(private readonly db: AeraDatabase) {}

  async grant(
    input: AskFieldReadIdentity & {
      approvedBy: string
      approvedAt: string
      expiresAt: string
      fields: AskCanonicalField[]
    },
  ): Promise<AskFieldReadGrant> {
    const started = Date.parse(input.approvedAt)
    const expires = Date.parse(input.expiresAt)
    if (
      !input.approvedBy ||
      input.approvedBy.length > 128 ||
      !isAskCanonicalFieldScope(input.canonicalType, input.fields) ||
      !Number.isFinite(started) ||
      !Number.isFinite(expires) ||
      expires <= started ||
      expires - started > ASK_FIELD_GRANT_MAX_DAYS * 86_400_000
    )
      throw new Error('Invalid owner ASK first-party field consent')
    const revision = randomUUID()
    // Member revocation/downgrade and the grant commit share a row lock.
    // A stale API request may not create a grant after its owner lost access.
    await this.db.transaction(async (tx) => {
      const [owner] = await tx
        .select()
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, input.workspaceId),
            eq(workspaceMemberships.userId, input.approvedBy),
          ),
        )
        .for('update')
        .limit(1)
      if (!owner || owner.role !== 'owner' || owner.status !== 'active')
        throw new Error('ASK_FIELD_OWNER_PERMISSION_DENIED')
      const [workspace] = await tx
        .select({ status: workspaces.status })
        .from(workspaces)
        .where(eq(workspaces.id, input.workspaceId))
        .limit(1)
      if (!workspace || workspace.status !== 'active')
        throw new Error('ASK_FIELD_WORKSPACE_INACTIVE')
      const [connection] = await tx
        .select()
        .from(connections)
        .where(
          and(
            eq(connections.id, input.connectionId),
            eq(connections.workspaceId, input.workspaceId),
            ne(connections.status, 'disconnected'),
          ),
        )
        .limit(1)
      if (
        !connection ||
        ((connection.capabilities ?? {}) as Record<string, unknown>)[
          CAPABILITY_FOR_TYPE[input.canonicalType]
        ] !== true
      )
        throw new Error('ASK field grant connection scope not supported')
      await tx
        .insert(askFieldReadConsents)
        .values({
          ...input,
          purpose: ASK_FIELD_PURPOSE,
          revision,
          enabled: true,
          revokedAt: null,
        })
        .onConflictDoUpdate({
          target: [
            askFieldReadConsents.workspaceId,
            askFieldReadConsents.connectionId,
            askFieldReadConsents.canonicalType,
            askFieldReadConsents.purpose,
          ],
          set: {
            fields: input.fields,
            approvedBy: input.approvedBy,
            approvedAt: input.approvedAt,
            expiresAt: input.expiresAt,
            revision,
            enabled: true,
            revokedAt: null,
          },
        })
      // Consent and its identifying audit are one PostgreSQL transaction:
      // a crash cannot leave a silently approved field scope.
      await tx.insert(auditLog).values({
        id: 'audit_' + randomUUID(),
        workspaceId: input.workspaceId,
        actorId: input.approvedBy,
        action: 'ASK_FIELD_GRANT',
        targetType: 'ask_field_consent',
        targetId: input.connectionId + ':' + input.canonicalType,
        at: input.approvedAt,
        details: {
          purpose: ASK_FIELD_PURPOSE,
          fieldCount: input.fields.length,
          revision,
        },
      })
    })
    return {
      workspaceId: input.workspaceId,
      connectionId: input.connectionId,
      canonicalType: input.canonicalType,
      fields: input.fields,
      approvedAt: input.approvedAt,
      expiresAt: input.expiresAt,
      revision,
      purpose: ASK_FIELD_PURPOSE,
    }
  }

  async grantSummary(
    input: AskFieldReadIdentity & { at: string },
  ): Promise<AskFieldReadGrant | null> {
    if (!Number.isFinite(Date.parse(input.at))) return null
    const [grant] = await this.db
      .select({
        fields: askFieldReadConsents.fields,
        approvedAt: askFieldReadConsents.approvedAt,
        expiresAt: askFieldReadConsents.expiresAt,
        revision: askFieldReadConsents.revision,
      })
      .from(askFieldReadConsents)
      .innerJoin(
        connections,
        and(
          eq(connections.id, askFieldReadConsents.connectionId),
          eq(connections.workspaceId, askFieldReadConsents.workspaceId),
          ne(connections.status, 'disconnected'),
        ),
      )
      .innerJoin(
        workspaceMemberships,
        and(
          eq(workspaceMemberships.workspaceId, askFieldReadConsents.workspaceId),
          eq(workspaceMemberships.userId, askFieldReadConsents.approvedBy),
          eq(workspaceMemberships.role, 'owner'),
          eq(workspaceMemberships.status, 'active'),
        ),
      )
      .innerJoin(
        workspaces,
        and(eq(workspaces.id, askFieldReadConsents.workspaceId), eq(workspaces.status, 'active')),
      )
      .where(
        and(
          eq(askFieldReadConsents.workspaceId, input.workspaceId),
          eq(askFieldReadConsents.connectionId, input.connectionId),
          eq(askFieldReadConsents.canonicalType, input.canonicalType),
          eq(askFieldReadConsents.purpose, ASK_FIELD_PURPOSE),
          eq(askFieldReadConsents.enabled, true),
          isNull(askFieldReadConsents.revokedAt),
          gt(askFieldReadConsents.expiresAt, input.at),
        ),
      )
      .limit(1)
    if (!grant || !isAskCanonicalFieldScope(input.canonicalType, grant.fields)) return null
    return {
      workspaceId: input.workspaceId,
      connectionId: input.connectionId,
      canonicalType: input.canonicalType,
      fields: grant.fields,
      approvedAt: new Date(grant.approvedAt).toISOString(),
      expiresAt: new Date(grant.expiresAt).toISOString(),
      revision: grant.revision,
      purpose: ASK_FIELD_PURPOSE,
    }
  }

  async revoke(
    input: AskFieldReadIdentity & {
      at: string
      revokedBy: string
    },
  ): Promise<void> {
    if (!Number.isFinite(Date.parse(input.at))) throw new Error('Invalid revoke time')
    await this.db.transaction(async (tx) => {
      const [owner] = await tx
        .select()
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, input.workspaceId),
            eq(workspaceMemberships.userId, input.revokedBy),
          ),
        )
        .for('update')
        .limit(1)
      if (!owner || owner.role !== 'owner' || owner.status !== 'active')
        throw new Error('ASK_FIELD_OWNER_PERMISSION_DENIED')
      await tx
        .update(askFieldReadConsents)
        .set({
          enabled: false,
          revokedAt: input.at,
          revision: randomUUID(),
        })
        .where(
          and(
            eq(askFieldReadConsents.workspaceId, input.workspaceId),
            eq(askFieldReadConsents.connectionId, input.connectionId),
            eq(askFieldReadConsents.canonicalType, input.canonicalType),
            eq(askFieldReadConsents.purpose, ASK_FIELD_PURPOSE),
          ),
        )
      await tx.insert(auditLog).values({
        id: 'audit_' + randomUUID(),
        workspaceId: input.workspaceId,
        actorId: input.revokedBy,
        action: 'ASK_FIELD_REVOKE',
        targetType: 'ask_field_consent',
        targetId: input.connectionId + ':' + input.canonicalType,
        at: input.at,
        details: { purpose: ASK_FIELD_PURPOSE },
      })
    })
  }

  /**
   * Compensation for a session revoked after the grant transaction committed.
   * CAS revision prevents invalidating a later, separately approved grant.
   * This operation is server-internal and never exposed as an HTTP action.
   */
  async invalidateRevision(
    input: AskFieldReadIdentity & {
      revision: string
      at: string
    },
  ): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(input.revision) || !Number.isFinite(Date.parse(input.at)))
      throw new Error('Invalid Ask grant revision')
    return this.db.transaction(async (tx) => {
      const changed = await tx
        .update(askFieldReadConsents)
        .set({
          enabled: false,
          revokedAt: input.at,
          revision: randomUUID(),
        })
        .where(
          and(
            eq(askFieldReadConsents.workspaceId, input.workspaceId),
            eq(askFieldReadConsents.connectionId, input.connectionId),
            eq(askFieldReadConsents.canonicalType, input.canonicalType),
            eq(askFieldReadConsents.purpose, ASK_FIELD_PURPOSE),
            eq(askFieldReadConsents.revision, input.revision),
            eq(askFieldReadConsents.enabled, true),
          ),
        )
        .returning({ revision: askFieldReadConsents.revision })
      if (changed.length > 0)
        await tx.insert(auditLog).values({
          id: 'audit_' + randomUUID(),
          workspaceId: input.workspaceId,
          actorId: 'system',
          action: 'ASK_FIELD_GRANT_INVALIDATED',
          targetType: 'ask_field_consent',
          targetId: input.connectionId + ':' + input.canonicalType,
          at: input.at,
          details: { purpose: ASK_FIELD_PURPOSE, priorRevision: input.revision },
        })
      return changed.length > 0
    })
  }

  async inspect(
    input: AskFieldReadIdentity & {
      actorId: string
      recordId: string
      requestedFields: AskCanonicalField[]
      at: string
    },
  ): Promise<AskFieldReadResult | null> {
    if (!input.actorId || input.actorId.length > 128) return null
    if (
      input.recordId.length < 1 ||
      input.recordId.length > 256 ||
      /[\u0000-\u001f\u007f]/u.test(input.recordId) ||
      !isAskCanonicalFieldScope(input.canonicalType, input.requestedFields)
    )
      return null
    const permittedOwner = async () => {
      const [membership] = await this.db
        .select({
          role: workspaceMemberships.role,
          status: workspaceMemberships.status,
        })
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, input.workspaceId),
            eq(workspaceMemberships.userId, input.actorId),
          ),
        )
        .limit(1)
      return membership?.role === 'owner' && membership.status === 'active'
    }
    if (!(await permittedOwner())) return null
    const original = await this.grantSummary(input)
    if (!original || input.requestedFields.some((field) => !original.fields.includes(field)))
      return null
    const [connected] = await this.db
      .select({
        capabilities: connections.capabilities,
      })
      .from(connections)
      .where(
        and(
          eq(connections.id, input.connectionId),
          eq(connections.workspaceId, input.workspaceId),
          ne(connections.status, 'disconnected'),
        ),
      )
      .limit(1)
    if (
      !connected ||
      ((connected.capabilities ?? {}) as Record<string, unknown>)[
        CAPABILITY_FOR_TYPE[input.canonicalType]
      ] !== true
    )
      return null
    const [data] = await this.db
      .select()
      .from(canonicalRecords)
      .where(
        and(
          eq(canonicalRecords.id, input.recordId),
          eq(canonicalRecords.workspaceId, input.workspaceId),
          eq(canonicalRecords.connectionId, input.connectionId),
          eq(canonicalRecords.canonicalType, input.canonicalType),
          eq(canonicalRecords.deleted, false),
        ),
      )
      .limit(1)
    if (!data) return null
    const fields: Partial<Record<AskCanonicalField, unknown>> = {}
    for (const field of input.requestedFields) fields[field] = selectedValue(field, data)
    const latest = await this.grantSummary({
      ...input,
      at: new Date().toISOString(),
    })
    if (
      !(await permittedOwner()) ||
      !latest ||
      latest.revision !== original.revision ||
      latest.expiresAt !== original.expiresAt ||
      latest.fields.length !== original.fields.length ||
      latest.fields.some((value, i) => value !== original.fields[i])
    )
      return null
    // The final grant/actor check and the metadata-only audit share one
    // transaction. Revocation and renewal update the same consent row, so
    // neither can interleave between this final check and the durable audit.
    // A failed audit MUST suppress the first-party field response.
    const auditAccepted = await this.db.transaction(async (tx) => {
      const [actor] = await tx
        .select({
          role: workspaceMemberships.role,
          status: workspaceMemberships.status,
        })
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, input.workspaceId),
            eq(workspaceMemberships.userId, input.actorId),
          ),
        )
        .for('update')
        .limit(1)
      if (actor?.role !== 'owner' || actor.status !== 'active') return false
      const [current] = await tx
        .select({
          revision: askFieldReadConsents.revision,
          fields: askFieldReadConsents.fields,
          expiresAt: askFieldReadConsents.expiresAt,
          approvedBy: askFieldReadConsents.approvedBy,
          enabled: askFieldReadConsents.enabled,
          revokedAt: askFieldReadConsents.revokedAt,
        })
        .from(askFieldReadConsents)
        .where(
          and(
            eq(askFieldReadConsents.workspaceId, input.workspaceId),
            eq(askFieldReadConsents.connectionId, input.connectionId),
            eq(askFieldReadConsents.canonicalType, input.canonicalType),
            eq(askFieldReadConsents.purpose, ASK_FIELD_PURPOSE),
          ),
        )
        .for('update')
        .limit(1)
      if (
        !current ||
        !current.enabled ||
        current.revokedAt !== null ||
        current.revision !== original.revision ||
        Date.parse(current.expiresAt) <= Date.now() ||
        !isAskCanonicalFieldScope(input.canonicalType, current.fields) ||
        input.requestedFields.some((field) => !current.fields.includes(field))
      )
        return false
      const [approver] = await tx
        .select({
          role: workspaceMemberships.role,
          status: workspaceMemberships.status,
        })
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, input.workspaceId),
            eq(workspaceMemberships.userId, current.approvedBy),
          ),
        )
        .limit(1)
      if (approver?.role !== 'owner' || approver.status !== 'active') return false
      const [workspace] = await tx
        .select({ status: workspaces.status })
        .from(workspaces)
        .where(eq(workspaces.id, input.workspaceId))
        .limit(1)
      const [connection] = await tx
        .select({
          status: connections.status,
          capabilities: connections.capabilities,
        })
        .from(connections)
        .where(
          and(
            eq(connections.id, input.connectionId),
            eq(connections.workspaceId, input.workspaceId),
          ),
        )
        .limit(1)
      if (
        workspace?.status !== 'active' ||
        !connection ||
        connection.status === 'disconnected' ||
        ((connection.capabilities ?? {}) as Record<string, unknown>)[
          CAPABILITY_FOR_TYPE[input.canonicalType]
        ] !== true
      )
        return false
      // A deletion/retention sweep after the initial field projection must
      // suppress disclosure. Lock this one canonical record until the audit
      // has committed instead of relying on a stale earlier SELECT.
      const [currentRecord] = await tx
        .select({
          id: canonicalRecords.id,
          updatedAt: canonicalRecords.updatedAt,
        })
        .from(canonicalRecords)
        .where(
          and(
            eq(canonicalRecords.id, input.recordId),
            eq(canonicalRecords.workspaceId, input.workspaceId),
            eq(canonicalRecords.connectionId, input.connectionId),
            eq(canonicalRecords.canonicalType, input.canonicalType),
            eq(canonicalRecords.deleted, false),
          ),
        )
        .for('update')
        .limit(1)
      if (!currentRecord || Date.parse(currentRecord.updatedAt) !== Date.parse(data.updatedAt))
        return false
      await tx.insert(auditLog).values({
        id: 'audit_' + randomUUID(),
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        action: 'ASK_FIELD_READ',
        targetType: 'ask_field_consent',
        targetId: input.connectionId + ':' + input.canonicalType,
        at: new Date().toISOString(),
        details: {
          purpose: ASK_FIELD_PURPOSE,
          fieldCount: input.requestedFields.length,
          recordScope: 'one_canonical_record',
        },
      })
      return true
    })
    if (!auditAccepted) return null
    return {
      recordId: data.id,
      connectionId: input.connectionId,
      canonicalType: input.canonicalType,
      state: data.state,
      occurredAt: new Date(data.occurredAt).toISOString(),
      updatedAt: new Date(data.updatedAt).toISOString(),
      fields,
      grantRevision: original.revision,
      sourceCompletenessVerified: false,
      providerTokenPermissionsVerified: false,
      modelDisclosureAllowed: false,
      provenance: 'stored_canonical_record',
    }
  }
}
