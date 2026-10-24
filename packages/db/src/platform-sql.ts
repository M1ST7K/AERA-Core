import { randomUUID } from 'node:crypto'
import {
  PlatformRuleError,
  assertBotExecutable,
  PROPERTY_TYPES,
  assertApiName,
  assertAssociationKind,
  assertExtensionConfig,
  assertExtensionKey,
  assertLabel,
  assertPropertyKey,
  assertSlug,
  coercePropertyValue,
  isPlatformPermission,
  parseBotSteps,
  publicContentOf,
  readPropertyValue,
  type AuditAction,
  type BotStep,
  type ContentEntry,
  type CustomObjectProperty,
  type CustomObjectRecord,
  type DatasetSource,
  type PermissionSet,
  type PlatformPermission,
  type PropertyType,
  type PublicContent,
  type SavedDataset,
} from '@aera/domain'
import { and, asc, eq, gt, sql } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import * as s from './schema'

const iso = (value: string) => new Date(value).toISOString()
const isoOrNull = (value: string | null) => (value === null ? null : iso(value))

function audit(
  db: AeraDatabase,
  workspaceId: string,
  action: AuditAction,
  actorId: string,
  targetType: string,
  targetId: string,
  at: string,
  details: Record<string, string | number | boolean | null>,
) {
  return db.insert(s.auditLog).values({
    id: `audit_${randomUUID()}`,
    workspaceId,
    actorId,
    action,
    targetType,
    targetId,
    at,
    details,
  })
}

async function isUniqueViolation(error: unknown): Promise<boolean> {
  const text = error instanceof Error ? error.message : String(error)
  return (
    text.includes('23505') ||
    text.toLowerCase().includes('unique') ||
    text.includes('duplicate key')
  )
}

function propertyOf(row: typeof s.customObjectProperties.$inferSelect): CustomObjectProperty {
  return {
    id: row.id,
    definitionId: row.definitionId,
    key: row.key,
    label: row.label,
    valueType: row.valueType as PropertyType,
    required: row.required,
    createdAt: iso(row.createdAt),
  }
}

export function platformSqlMethods(db: AeraDatabase, workspaceId: string) {
  const W = <T extends { workspaceId: unknown }>(table: T) =>
    eq(table.workspaceId as never, workspaceId)

  const loadProperties = async (definitionId: string) => {
    const rows = await db
      .select()
      .from(s.customObjectProperties)
      .where(
        and(W(s.customObjectProperties), eq(s.customObjectProperties.definitionId, definitionId)),
      )
    return rows.map(propertyOf)
  }

  const toRecord = async (
    row: typeof s.customObjectRecords.$inferSelect,
  ): Promise<CustomObjectRecord> => {
    const properties = await loadProperties(row.definitionId)
    const valuesRows = await db
      .select()
      .from(s.customObjectValues)
      .where(and(W(s.customObjectValues), eq(s.customObjectValues.recordId, row.id)))
    const values: CustomObjectRecord['values'] = {}
    for (const property of properties) {
      const stored = valuesRows.find((item) => item.propertyId === property.id)
      values[property.key] = stored
        ? readPropertyValue(property.valueType, {
            valueText: stored.valueText,
            valueNumber: stored.valueNumber,
            valueBoolean: stored.valueBoolean,
            valueTime: isoOrNull(stored.valueTime),
          })
        : null
    }
    return {
      id: row.id,
      definitionId: row.definitionId,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
      values,
    }
  }

  const loadBot = async (id: string) => {
    const [bot] = await db
      .select()
      .from(s.automationBots)
      .where(and(W(s.automationBots), eq(s.automationBots.id, id)))
      .limit(1)
    if (!bot) return null
    const steps = await db
      .select()
      .from(s.automationSteps)
      .where(eq(s.automationSteps.botId, id))
      .orderBy(asc(s.automationSteps.position))
    return {
      id: bot.id,
      name: bot.name,
      steps: parseBotSteps(steps.map((step) => step.config)),
      createdAt: iso(bot.createdAt),
      updatedAt: iso(bot.updatedAt),
    }
  }

  return {
    async listCustomDefinitions() {
      const rows = await db
        .select()
        .from(s.customObjectDefinitions)
        .where(W(s.customObjectDefinitions))
      return rows.map((row) => ({
        id: row.id,
        apiName: row.apiName,
        label: row.label,
        createdAt: iso(row.createdAt),
        updatedAt: iso(row.updatedAt),
      }))
    },
    async createCustomDefinition(input: {
      id: string
      apiName: string
      label: string
      at: string
      actorId: string
    }) {
      const apiName = assertApiName(input.apiName)
      const label = assertLabel(input.label)
      try {
        await db.insert(s.customObjectDefinitions).values({
          id: input.id,
          workspaceId,
          apiName,
          label,
          createdAt: input.at,
          updatedAt: input.at,
        })
      } catch (error) {
        if (await isUniqueViolation(error)) throw new PlatformRuleError('DEFINITION_EXISTS')
        throw error
      }
      await audit(
        db,
        workspaceId,
        'platform_object_changed',
        input.actorId,
        'custom_object_definition',
        input.id,
        input.at,
        { apiName },
      )
      return { id: input.id, apiName, label, createdAt: input.at, updatedAt: input.at }
    },
    async addCustomProperty(input: {
      id: string
      definitionId: string
      key: string
      label: string
      valueType: PropertyType
      required: boolean
      at: string
      actorId: string
    }) {
      const [definition] = await db
        .select({ id: s.customObjectDefinitions.id })
        .from(s.customObjectDefinitions)
        .where(
          and(W(s.customObjectDefinitions), eq(s.customObjectDefinitions.id, input.definitionId)),
        )
        .limit(1)
      if (!definition) throw new PlatformRuleError('DEFINITION_NOT_FOUND')
      if (!(PROPERTY_TYPES as readonly string[]).includes(input.valueType))
        throw new PlatformRuleError('VALIDATION_FAILED')
      const key = assertPropertyKey(input.key)
      try {
        await db.insert(s.customObjectProperties).values({
          id: input.id,
          workspaceId,
          definitionId: input.definitionId,
          key,
          label: assertLabel(input.label),
          valueType: input.valueType,
          required: input.required,
          createdAt: input.at,
        })
      } catch (error) {
        if (await isUniqueViolation(error)) throw new PlatformRuleError('PROPERTY_EXISTS')
        throw error
      }
      await audit(
        db,
        workspaceId,
        'platform_object_changed',
        input.actorId,
        'custom_object_property',
        input.id,
        input.at,
        { key },
      )
      return {
        id: input.id,
        definitionId: input.definitionId,
        key,
        label: assertLabel(input.label),
        valueType: input.valueType,
        required: input.required,
        createdAt: input.at,
      }
    },
    async listCustomProperties(definitionId: string) {
      return loadProperties(definitionId)
    },
    async createCustomRecord(input: {
      id: string
      definitionId: string
      values: Record<string, unknown>
      at: string
      actorId: string
    }) {
      const properties = await loadProperties(input.definitionId)
      if (properties.length === 0) {
        const [definition] = await db
          .select({ id: s.customObjectDefinitions.id })
          .from(s.customObjectDefinitions)
          .where(
            and(W(s.customObjectDefinitions), eq(s.customObjectDefinitions.id, input.definitionId)),
          )
          .limit(1)
        if (!definition) throw new PlatformRuleError('DEFINITION_NOT_FOUND')
      } else if (!properties.every((property) => property.definitionId === input.definitionId)) {
        throw new PlatformRuleError('DEFINITION_NOT_FOUND')
      }
      const [definition] = await db
        .select({ id: s.customObjectDefinitions.id })
        .from(s.customObjectDefinitions)
        .where(
          and(W(s.customObjectDefinitions), eq(s.customObjectDefinitions.id, input.definitionId)),
        )
        .limit(1)
      if (!definition) throw new PlatformRuleError('DEFINITION_NOT_FOUND')
      const cells: Array<{
        property: CustomObjectProperty
        stored: ReturnType<typeof coercePropertyValue>
      }> = []
      for (const property of properties) {
        const present = Object.prototype.hasOwnProperty.call(input.values, property.key)
        if (!present || input.values[property.key] === undefined) {
          if (property.required) throw new PlatformRuleError('REQUIRED_PROPERTY')
          continue
        }
        cells.push({
          property,
          stored: coercePropertyValue(property.valueType, input.values[property.key]),
        })
      }
      for (const key of Object.keys(input.values)) {
        if (!properties.some((property) => property.key === key))
          throw new PlatformRuleError('UNKNOWN_PROPERTY')
      }
      await db.transaction(async (tx) => {
        await tx.insert(s.customObjectRecords).values({
          id: input.id,
          workspaceId,
          definitionId: input.definitionId,
          createdAt: input.at,
          updatedAt: input.at,
        })
        for (const cell of cells) {
          await tx.insert(s.customObjectValues).values({
            id: `val_${input.id}_${cell.property.id}`,
            workspaceId,
            recordId: input.id,
            propertyId: cell.property.id,
            ...cell.stored,
          })
        }
        await tx.insert(s.auditLog).values({
          id: `audit_${randomUUID()}`,
          workspaceId,
          actorId: input.actorId,
          action: 'platform_object_changed',
          targetType: 'custom_object_record',
          targetId: input.id,
          at: input.at,
          details: { definitionId: input.definitionId },
        })
      })
      const [row] = await db
        .select()
        .from(s.customObjectRecords)
        .where(eq(s.customObjectRecords.id, input.id))
        .limit(1)
      return toRecord(row!)
    },
    async listCustomRecords(query: {
      definitionId: string
      limit: number
      cursor: string | null
      filterProperty: string | null
      filterEquals: string | null
    }) {
      const filters = [
        W(s.customObjectRecords),
        eq(s.customObjectRecords.definitionId, query.definitionId),
      ]
      if (query.cursor) filters.push(gt(s.customObjectRecords.id, query.cursor))
      const rows = await db
        .select()
        .from(s.customObjectRecords)
        .where(and(...filters))
        .orderBy(asc(s.customObjectRecords.id))
      const records: CustomObjectRecord[] = []
      for (const row of rows) {
        const record = await toRecord(row)
        if (query.filterProperty) {
          const value = record.values[query.filterProperty]
          if (String(value) !== query.filterEquals) continue
        }
        records.push(record)
      }
      const page = records.slice(0, query.limit)
      return {
        records: page,
        nextCursor: records.length > query.limit ? page[page.length - 1]!.id : null,
      }
    },
    async associateCustomRecords(input: {
      id: string
      fromRecordId: string
      toRecordId: string
      kind: string
      at: string
      actorId: string
    }) {
      const rows = await db
        .select({ id: s.customObjectRecords.id })
        .from(s.customObjectRecords)
        .where(W(s.customObjectRecords))
      const ids = new Set(rows.map((row) => row.id))
      if (!ids.has(input.fromRecordId) || !ids.has(input.toRecordId))
        throw new PlatformRuleError('RECORD_NOT_FOUND')
      const kind = assertAssociationKind(input.kind)
      await db.insert(s.customObjectAssociations).values({
        id: input.id,
        workspaceId,
        fromRecordId: input.fromRecordId,
        toRecordId: input.toRecordId,
        kind,
        createdAt: input.at,
      })
      await audit(
        db,
        workspaceId,
        'platform_object_changed',
        input.actorId,
        'custom_object_association',
        input.id,
        input.at,
        { kind },
      )
      return {
        id: input.id,
        fromRecordId: input.fromRecordId,
        toRecordId: input.toRecordId,
        kind,
        createdAt: input.at,
      }
    },
    async createPermissionSet(input: {
      id: string
      name: string
      permissions: string[]
      at: string
      actorId: string
    }) {
      const name = assertLabel(input.name)
      const permissions: PlatformPermission[] = []
      for (const permission of input.permissions) {
        if (!isPlatformPermission(permission)) throw new PlatformRuleError('VALIDATION_FAILED')
        if (!permissions.includes(permission)) permissions.push(permission)
      }
      if (permissions.length === 0) throw new PlatformRuleError('VALIDATION_FAILED')
      try {
        await db.transaction(async (tx) => {
          await tx
            .insert(s.permissionSets)
            .values({ id: input.id, workspaceId, name, createdAt: input.at })
          for (const permission of permissions) {
            await tx
              .insert(s.permissionSetGrants)
              .values({ setId: input.id, workspaceId, permission })
          }
          await tx.insert(s.auditLog).values({
            id: `audit_${randomUUID()}`,
            workspaceId,
            actorId: input.actorId,
            action: 'platform_permission_set_changed',
            targetType: 'permission_set',
            targetId: input.id,
            at: input.at,
            details: { name },
          })
        })
      } catch (error) {
        if (await isUniqueViolation(error)) throw new PlatformRuleError('PERMISSION_SET_EXISTS')
        throw error
      }
      return { id: input.id, name, permissions, memberIds: [], createdAt: input.at }
    },
    async assignPermissionSet(input: {
      setId: string
      userId: string
      at: string
      actorId: string
    }) {
      const [set] = await db
        .select({ id: s.permissionSets.id })
        .from(s.permissionSets)
        .where(and(W(s.permissionSets), eq(s.permissionSets.id, input.setId)))
        .limit(1)
      if (!set) throw new PlatformRuleError('PERMISSION_SET_NOT_FOUND')
      await db
        .insert(s.permissionSetMembers)
        .values({ setId: input.setId, workspaceId, userId: input.userId })
        .onConflictDoNothing()
      await audit(
        db,
        workspaceId,
        'platform_permission_set_changed',
        input.actorId,
        'permission_set_member',
        input.setId,
        input.at,
        {
          userId: input.userId,
        },
      )
    },
    async listPermissionSets() {
      const sets = await db.select().from(s.permissionSets).where(W(s.permissionSets))
      const grants = await db.select().from(s.permissionSetGrants).where(W(s.permissionSetGrants))
      const members = await db
        .select()
        .from(s.permissionSetMembers)
        .where(W(s.permissionSetMembers))
      return sets.map((set) => ({
        id: set.id,
        name: set.name,
        permissions: grants
          .filter((grant) => grant.setId === set.id)
          .map((grant) => grant.permission)
          .filter(isPlatformPermission),
        memberIds: members
          .filter((member) => member.setId === set.id)
          .map((member) => member.userId),
        createdAt: iso(set.createdAt),
      })) satisfies PermissionSet[]
    },
    async platformGrantsFor(userId: string) {
      const members = await db
        .select()
        .from(s.permissionSetMembers)
        .where(and(W(s.permissionSetMembers), eq(s.permissionSetMembers.userId, userId)))
      const grants = await db.select().from(s.permissionSetGrants).where(W(s.permissionSetGrants))
      const granted = new Set<PlatformPermission>()
      for (const member of members) {
        for (const grant of grants) {
          if (grant.setId === member.setId && isPlatformPermission(grant.permission))
            granted.add(grant.permission)
        }
      }
      return [...granted]
    },
    async saveIdpConfig(input: {
      id: string
      issuer: string
      audience: string
      publicKeyPem: string
      at: string
      actorId: string
    }) {
      const [existing] = await db
        .select()
        .from(s.enterpriseIdpConfigs)
        .where(eq(s.enterpriseIdpConfigs.workspaceId, workspaceId))
        .limit(1)
      const issuer = assertLabel(input.issuer)
      const audience = assertLabel(input.audience)
      const id = existing?.id ?? input.id
      if (existing) {
        await db
          .update(s.enterpriseIdpConfigs)
          .set({ issuer, audience, publicKeyPem: input.publicKeyPem, updatedAt: input.at })
          .where(eq(s.enterpriseIdpConfigs.workspaceId, workspaceId))
      } else {
        await db.insert(s.enterpriseIdpConfigs).values({
          workspaceId,
          id,
          issuer,
          audience,
          publicKeyPem: input.publicKeyPem,
          createdAt: input.at,
          updatedAt: input.at,
        })
      }
      await audit(
        db,
        workspaceId,
        'platform_sso_changed',
        input.actorId,
        'enterprise_idp',
        id,
        input.at,
        { issuer },
      )
      return {
        id,
        issuer,
        audience,
        publicKeyPem: input.publicKeyPem,
        createdAt: iso(existing?.createdAt ?? input.at),
        updatedAt: input.at,
      }
    },
    async getIdpConfig() {
      const [row] = await db
        .select()
        .from(s.enterpriseIdpConfigs)
        .where(eq(s.enterpriseIdpConfigs.workspaceId, workspaceId))
        .limit(1)
      if (!row) return null
      return {
        id: row.id,
        issuer: row.issuer,
        audience: row.audience,
        publicKeyPem: row.publicKeyPem,
        createdAt: iso(row.createdAt),
        updatedAt: iso(row.updatedAt),
      }
    },
    async insertVerifiedAssertion(input: {
      id: string
      assertionId: string
      subject: string
      verifiedAt: string
      expiresAt: string
      actorId: string
    }) {
      try {
        await db.insert(s.enterpriseSsoAssertions).values({
          id: input.id,
          workspaceId,
          assertionId: input.assertionId,
          subject: input.subject,
          verifiedAt: input.verifiedAt,
          expiresAt: input.expiresAt,
        })
      } catch (error) {
        if (await isUniqueViolation(error)) throw new PlatformRuleError('ASSERTION_REPLAY')
        throw error
      }
      await audit(
        db,
        workspaceId,
        'platform_assertion_verified',
        input.actorId,
        'sso_assertion',
        input.id,
        input.verifiedAt,
        {
          subject: input.subject,
        },
      )
      return {
        id: input.id,
        assertionId: input.assertionId,
        subject: input.subject,
        verifiedAt: input.verifiedAt,
        expiresAt: input.expiresAt,
        consumedAt: null,
      }
    },
    async getAssertion(id: string) {
      const [row] = await db
        .select()
        .from(s.enterpriseSsoAssertions)
        .where(and(W(s.enterpriseSsoAssertions), eq(s.enterpriseSsoAssertions.id, id)))
        .limit(1)
      if (!row) return null
      return {
        id: row.id,
        assertionId: row.assertionId,
        subject: row.subject,
        verifiedAt: iso(row.verifiedAt),
        expiresAt: iso(row.expiresAt),
        consumedAt: isoOrNull(row.consumedAt),
      }
    },
    async latestAssertionFor(subject: string) {
      const rows = await db
        .select()
        .from(s.enterpriseSsoAssertions)
        .where(and(W(s.enterpriseSsoAssertions), eq(s.enterpriseSsoAssertions.subject, subject)))
      rows.sort((a, b) => b.verifiedAt.localeCompare(a.verifiedAt))
      const row = rows[0]
      if (!row) return null
      return {
        id: row.id,
        assertionId: row.assertionId,
        subject: row.subject,
        verifiedAt: iso(row.verifiedAt),
        expiresAt: iso(row.expiresAt),
        consumedAt: isoOrNull(row.consumedAt),
      }
    },
    async consumeAssertion(id: string, at: string, actorId: string) {
      const rows = await db
        .update(s.enterpriseSsoAssertions)
        .set({ consumedAt: at })
        .where(
          and(
            W(s.enterpriseSsoAssertions),
            eq(s.enterpriseSsoAssertions.id, id),
            sql`${s.enterpriseSsoAssertions.consumedAt} is null`,
            sql`${s.enterpriseSsoAssertions.expiresAt} > ${at}`,
          ),
        )
        .returning()
      const row = rows[0]
      if (!row) return null
      await audit(db, workspaceId, 'platform_sso_changed', actorId, 'sso_assertion', id, at, {
        consumed: true,
      })
      return {
        id: row.id,
        assertionId: row.assertionId,
        subject: row.subject,
        verifiedAt: iso(row.verifiedAt),
        expiresAt: iso(row.expiresAt),
        consumedAt: iso(row.consumedAt!),
      }
    },
    async installExtension(input: {
      id: string
      key: string
      config: Record<string, string>
      at: string
      actorId: string
    }) {
      const key = assertExtensionKey(input.key)
      const config = assertExtensionConfig(input.config)
      const existing = await db.select().from(s.workspaceExtensions).where(W(s.workspaceExtensions))
      if (existing.some((item) => item.extensionKey === key && item.status === 'installed')) {
        throw new PlatformRuleError('EXTENSION_INSTALLED')
      }
      await db.insert(s.workspaceExtensions).values({
        id: input.id,
        workspaceId,
        extensionKey: key,
        status: 'installed',
        config,
        installedAt: input.at,
        installedBy: input.actorId,
      })
      await audit(
        db,
        workspaceId,
        'platform_extension_changed',
        input.actorId,
        'workspace_extension',
        input.id,
        input.at,
        {
          key,
          status: 'installed',
        },
      )
      return {
        id: input.id,
        key,
        status: 'installed' as const,
        config,
        installedAt: input.at,
        revokedAt: null,
        installedBy: input.actorId,
      }
    },
    async listExtensions() {
      const rows = await db.select().from(s.workspaceExtensions).where(W(s.workspaceExtensions))
      return rows.map((row) => ({
        id: row.id,
        key: row.extensionKey as 'record.activity' | 'source.health',
        status: row.status as 'installed' | 'revoked',
        config: row.config as Record<string, string>,
        installedAt: iso(row.installedAt),
        revokedAt: isoOrNull(row.revokedAt),
        installedBy: row.installedBy,
      }))
    },
    async revokeExtension(input: { id: string; confirm: boolean; at: string; actorId: string }) {
      if (input.confirm !== true) throw new PlatformRuleError('CONFIRMATION_REQUIRED')
      const rows = await db
        .update(s.workspaceExtensions)
        .set({ status: 'revoked', revokedAt: input.at })
        .where(
          and(
            W(s.workspaceExtensions),
            eq(s.workspaceExtensions.id, input.id),
            eq(s.workspaceExtensions.status, 'installed'),
          ),
        )
        .returning()
      const row = rows[0]
      if (!row) throw new PlatformRuleError('EXTENSION_NOT_FOUND')
      await audit(
        db,
        workspaceId,
        'platform_extension_changed',
        input.actorId,
        'workspace_extension',
        row.id,
        input.at,
        {
          key: row.extensionKey,
          status: 'revoked',
        },
      )
      return {
        id: row.id,
        key: row.extensionKey as 'record.activity' | 'source.health',
        status: 'revoked' as const,
        config: row.config as Record<string, string>,
        installedAt: iso(row.installedAt),
        revokedAt: iso(row.revokedAt!),
        installedBy: row.installedBy,
      }
    },
    async saveDataset(input: {
      id: string
      name: string
      source: DatasetSource
      at: string
      actorId: string
    }) {
      if (input.source.kind === 'custom_object') {
        const [definition] = await db
          .select({ id: s.customObjectDefinitions.id })
          .from(s.customObjectDefinitions)
          .where(
            and(
              W(s.customObjectDefinitions),
              eq(s.customObjectDefinitions.id, input.source.definitionId),
            ),
          )
          .limit(1)
        if (!definition) throw new PlatformRuleError('DEFINITION_NOT_FOUND')
      }
      await db.insert(s.savedDatasets).values({
        id: input.id,
        workspaceId,
        name: assertLabel(input.name),
        sourceKind: input.source.kind,
        metricKeys: input.source.kind === 'metrics' ? input.source.keys : null,
        definitionId: input.source.kind === 'custom_object' ? input.source.definitionId : null,
        createdAt: input.at,
      })
      return {
        id: input.id,
        name: assertLabel(input.name),
        source: input.source,
        createdAt: input.at,
      }
    },
    async listDatasets() {
      const rows = await db.select().from(s.savedDatasets).where(W(s.savedDatasets))
      return rows.map(datasetOf)
    },
    async getDataset(id: string) {
      const [row] = await db
        .select()
        .from(s.savedDatasets)
        .where(and(W(s.savedDatasets), eq(s.savedDatasets.id, id)))
        .limit(1)
      return row ? datasetOf(row) : null
    },
    async putDatasetExport(input: {
      id: string
      datasetId: string
      body: string
      freshnessAt: string | null
      at: string
      actorId: string
    }) {
      const dataset = await db
        .select({ id: s.savedDatasets.id })
        .from(s.savedDatasets)
        .where(and(W(s.savedDatasets), eq(s.savedDatasets.id, input.datasetId)))
        .limit(1)
      if (!dataset[0]) throw new PlatformRuleError('DATASET_NOT_FOUND')
      await db.insert(s.datasetExports).values({
        id: input.id,
        workspaceId,
        datasetId: input.datasetId,
        body: input.body,
        freshnessAt: input.freshnessAt,
        createdAt: input.at,
        createdBy: input.actorId,
      })
      await audit(
        db,
        workspaceId,
        'platform_dataset_exported',
        input.actorId,
        'dataset_export',
        input.id,
        input.at,
        {
          datasetId: input.datasetId,
        },
      )
      return {
        id: input.id,
        datasetId: input.datasetId,
        body: input.body,
        freshnessAt: input.freshnessAt,
        createdAt: input.at,
        createdBy: input.actorId,
      }
    },
    async getDatasetExport(id: string) {
      const [row] = await db
        .select()
        .from(s.datasetExports)
        .where(and(W(s.datasetExports), eq(s.datasetExports.id, id)))
        .limit(1)
      if (!row) return null
      return {
        id: row.id,
        datasetId: row.datasetId,
        body: row.body,
        freshnessAt: isoOrNull(row.freshnessAt),
        createdAt: iso(row.createdAt),
        createdBy: row.createdBy,
      }
    },
    async saveBot(input: {
      id: string
      name: string
      steps: BotStep[]
      at: string
      actorId: string
    }) {
      const existing = await loadBot(input.id)
      const name = assertLabel(input.name)
      await db.transaction(async (tx) => {
        if (existing) {
          await tx
            .update(s.automationBots)
            .set({ name, updatedAt: input.at })
            .where(eq(s.automationBots.id, input.id))
          await tx.delete(s.automationSteps).where(eq(s.automationSteps.botId, input.id))
        } else {
          await tx
            .insert(s.automationBots)
            .values({ id: input.id, workspaceId, name, createdAt: input.at, updatedAt: input.at })
        }
        for (const [position, step] of input.steps.entries()) {
          await tx.insert(s.automationSteps).values({
            id: `step_${input.id}_${position}`,
            workspaceId,
            botId: input.id,
            position,
            kind: step.kind,
            config: step,
          })
        }
      })
      return (await loadBot(input.id))!
    },
    async listBots() {
      const rows = await db.select().from(s.automationBots).where(W(s.automationBots))
      const bots = []
      for (const row of rows) {
        const bot = await loadBot(row.id)
        if (bot) bots.push(bot)
      }
      return bots
    },
    async getBot(id: string) {
      return loadBot(id)
    },
    async recordAutomationExecution(input: {
      id: string
      botId: string
      at: string
      actorId: string
    }) {
      const bot = await loadBot(input.botId)
      if (!bot) throw new PlatformRuleError('BOT_NOT_FOUND')
      assertBotExecutable(bot.steps)
      await db.transaction(async (tx) => {
        for (const step of bot.steps) {
          if (step.kind !== 'field_write') continue
          const [record] = await tx
            .select()
            .from(s.customObjectRecords)
            .where(and(W(s.customObjectRecords), eq(s.customObjectRecords.id, step.recordId)))
            .limit(1)
          if (!record) throw new PlatformRuleError('RECORD_NOT_FOUND')
          const [property] = await tx
            .select()
            .from(s.customObjectProperties)
            .where(
              and(
                eq(s.customObjectProperties.definitionId, record.definitionId),
                eq(s.customObjectProperties.key, step.propertyKey),
                eq(s.customObjectProperties.valueType, 'string'),
              ),
            )
            .limit(1)
          if (!property) throw new PlatformRuleError('RECORD_NOT_FOUND')
          const stored = coercePropertyValue('string', step.value)
          await tx
            .insert(s.customObjectValues)
            .values({
              id: `val_${record.id}_${property.id}`,
              workspaceId,
              recordId: record.id,
              propertyId: property.id,
              ...stored,
            })
            .onConflictDoUpdate({
              target: [s.customObjectValues.recordId, s.customObjectValues.propertyId],
              set: stored,
            })
          await tx
            .update(s.customObjectRecords)
            .set({ updatedAt: input.at })
            .where(eq(s.customObjectRecords.id, record.id))
        }
        await tx.insert(s.platformAutomationOutbox).values({
          id: input.id,
          workspaceId,
          botId: bot.id,
          delivered: false,
          summary: bot.steps.map((step) => step.kind).join(','),
          createdAt: input.at,
          actorId: input.actorId,
        })
        await tx.insert(s.auditLog).values({
          id: `audit_${randomUUID()}`,
          workspaceId,
          actorId: input.actorId,
          action: 'platform_automation_executed',
          targetType: 'automation_bot',
          targetId: bot.id,
          at: input.at,
          details: { delivered: false },
        })
      })
    },
    async listAutomationOutbox(botId: string) {
      const rows = await db
        .select()
        .from(s.platformAutomationOutbox)
        .where(and(W(s.platformAutomationOutbox), eq(s.platformAutomationOutbox.botId, botId)))
      return rows.map((row) => ({
        id: row.id,
        botId: row.botId,
        delivered: false as const,
        summary: row.summary,
        createdAt: iso(row.createdAt),
        actorId: row.actorId,
      }))
    },
    async saveContent(input: {
      id: string
      kind: 'page' | 'post'
      slug: string
      title: string
      body: string
      seoTitle: string | null
      seoDescription: string | null
      at: string
      actorId: string
    }) {
      if (input.body.length > 8000) throw new PlatformRuleError('VALIDATION_FAILED')
      const slug = assertSlug(input.slug)
      const title = assertLabel(input.title)
      const [existing] = await db
        .select()
        .from(s.contentEntries)
        .where(and(W(s.contentEntries), eq(s.contentEntries.id, input.id)))
        .limit(1)
      const clash = await db
        .select({ id: s.contentEntries.id })
        .from(s.contentEntries)
        .where(and(W(s.contentEntries), eq(s.contentEntries.slug, slug)))
      if (clash.some((item) => item.id !== input.id))
        throw new PlatformRuleError('CONTENT_SLUG_TAKEN')
      if (existing) {
        await db
          .update(s.contentEntries)
          .set({
            kind: input.kind,
            slug,
            title,
            body: input.body,
            seoTitle: input.seoTitle,
            seoDescription: input.seoDescription,
            updatedAt: input.at,
          })
          .where(eq(s.contentEntries.id, input.id))
      } else {
        await db.insert(s.contentEntries).values({
          id: input.id,
          workspaceId,
          kind: input.kind,
          slug,
          title,
          body: input.body,
          seoTitle: input.seoTitle,
          seoDescription: input.seoDescription,
          publishState: 'draft',
          publishedAt: null,
          updatedAt: input.at,
        })
      }
      await audit(
        db,
        workspaceId,
        'platform_content_changed',
        input.actorId,
        'content_entry',
        input.id,
        input.at,
        {
          slug,
          publishState: existing?.publishState ?? 'draft',
        },
      )
      const [row] = await db
        .select()
        .from(s.contentEntries)
        .where(eq(s.contentEntries.id, input.id))
        .limit(1)
      return contentOf(row!)
    },
    async listContent() {
      const rows = await db.select().from(s.contentEntries).where(W(s.contentEntries))
      return rows.map(contentOf)
    },
    async publishContent(input: { id: string; at: string; actorId: string }) {
      const [entry] = await db
        .select()
        .from(s.contentEntries)
        .where(and(W(s.contentEntries), eq(s.contentEntries.id, input.id)))
        .limit(1)
      if (!entry) throw new PlatformRuleError('CONTENT_NOT_FOUND')
      try {
        await db
          .update(s.contentEntries)
          .set({ publishState: 'published', publishedAt: input.at, updatedAt: input.at })
          .where(eq(s.contentEntries.id, input.id))
      } catch (error) {
        if (await isUniqueViolation(error)) throw new PlatformRuleError('CONTENT_SLUG_TAKEN')
        throw error
      }
      await audit(
        db,
        workspaceId,
        'platform_content_changed',
        input.actorId,
        'content_entry',
        input.id,
        input.at,
        {
          slug: entry.slug,
          publishState: 'published',
        },
      )
      const [row] = await db
        .select()
        .from(s.contentEntries)
        .where(eq(s.contentEntries.id, input.id))
        .limit(1)
      return contentOf(row!)
    },
    async getPublishedBySlug(slug: string) {
      const [row] = await db
        .select()
        .from(s.contentEntries)
        .where(
          and(
            W(s.contentEntries),
            eq(s.contentEntries.slug, slug),
            eq(s.contentEntries.publishState, 'published'),
          ),
        )
        .limit(1)
      return row ? publicContentOf(contentOf(row)) : null
    },
  }
}

function datasetOf(row: typeof s.savedDatasets.$inferSelect): SavedDataset {
  const source: DatasetSource =
    row.sourceKind === 'metrics'
      ? { kind: 'metrics', keys: (row.metricKeys as string[]) ?? [] }
      : { kind: 'custom_object', definitionId: row.definitionId ?? '' }
  return { id: row.id, name: row.name, source, createdAt: iso(row.createdAt) }
}

function contentOf(row: typeof s.contentEntries.$inferSelect): ContentEntry {
  return {
    id: row.id,
    kind: row.kind as 'page' | 'post',
    slug: row.slug,
    title: row.title,
    body: row.body,
    seoTitle: row.seoTitle,
    seoDescription: row.seoDescription,
    publishState: row.publishState as 'draft' | 'published',
    publishedAt: isoOrNull(row.publishedAt),
    updatedAt: iso(row.updatedAt),
  }
}

export async function findPublishedContentSql(
  db: AeraDatabase,
  slug: string,
): Promise<PublicContent | null> {
  const [row] = await db
    .select()
    .from(s.contentEntries)
    .where(and(eq(s.contentEntries.slug, slug), eq(s.contentEntries.publishState, 'published')))
    .limit(1)
  return row ? publicContentOf(contentOf(row)) : null
}
