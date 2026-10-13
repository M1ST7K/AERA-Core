import { createHash, randomUUID } from 'node:crypto'
import {
  assertInvestigationTransition,
  investigationAllowsContribution,
  investigationAllowsManagement,
  type Investigation,
  type InvestigationTimelineDetailValue,
  type InvestigationTimelineEvent,
  type Period,
} from '@aera/domain'
import { and, asc, desc, eq, sql } from 'drizzle-orm'
import * as core from './schema'
import * as s from './investigation-schema'
import type { AeraDatabase } from './store'

type ReadDatabase = Pick<AeraDatabase, 'select'>
type WriteDatabase = Pick<AeraDatabase, 'select' | 'insert' | 'update' | 'delete' | 'execute'>

type StoredSignalAttachment = {
  id: string
  timelineEventId: string
  attachedBy: string
  attachedAt: string
  signal: unknown
  evidence: unknown[]
}

export type StoredInvestigationView = {
  investigation: Investigation
  participantUserIds: string[]
  timeline: InvestigationTimelineEvent[]
  signalAttachments: StoredSignalAttachment[]
}

export type StoredInvestigationSummary = {
  investigation: Investigation
  participantCount: number
}

export type InvestigationStoreMutationResult = {
  view: StoredInvestigationView
  replayed: boolean
}

export type InvestigationStoreErrorCode =
  | 'INVESTIGATION_NOT_FOUND'
  | 'INVESTIGATION_VERSION_CONFLICT'
  | 'INVESTIGATION_IDEMPOTENCY_CONFLICT'
  | 'INVESTIGATION_INVALID_STATE'
  | 'INVESTIGATION_ACTIVE_MEMBER_REQUIRED'
  | 'INVESTIGATION_VALIDATION_FAILED'
  | 'INVESTIGATION_OWNER_CANNOT_PARTICIPATE'

export class InvestigationStoreError extends Error {
  constructor(
    readonly code: InvestigationStoreErrorCode,
    readonly currentVersion?: number,
  ) {
    super(code)
    this.name = 'InvestigationStoreError'
  }
}

export type CreateInvestigationStoreInput = {
  title: string
  summary?: string | null
}

export type ManageInvestigationStoreInput =
  | { type: 'metadata'; baseVersion: number; title?: string; summary?: string | null }
  | { type: 'owner'; baseVersion: number; ownerUserId: string }
  | { type: 'participant_add'; baseVersion: number; userId: string }
  | { type: 'participant_remove'; baseVersion: number; userId: string }
  | { type: 'resolve'; baseVersion: number; conclusion: string }
  | { type: 'reopen'; baseVersion: number }
  | { type: 'archive'; baseVersion: number }

export type AppendInvestigationRequest =
  | { type: 'note'; baseVersion: number; text: string }
  | { type: 'signal'; baseVersion: number; signalId: string; period: Period }

export type AppendInvestigationStoreInput =
  | Extract<AppendInvestigationRequest, { type: 'note' }>
  | (Extract<AppendInvestigationRequest, { type: 'signal' }> & {
      signalSnapshot: unknown
      evidenceSnapshots: readonly { evidenceId: string; snapshot: unknown }[]
    })

export const investigationCreateOperation = (): string => 'investigation:create'
export const investigationManageOperation = (
  investigationId: string,
  type: ManageInvestigationStoreInput['type'],
): string => `investigation:${investigationId}:manage:${type}`
export const investigationAppendOperation = (
  investigationId: string,
  type: AppendInvestigationRequest['type'],
): string => `investigation:${investigationId}:timeline:${type}`

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new InvestigationStoreError('INVESTIGATION_VALIDATION_FAILED')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const pairs = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    return `{${pairs.join(',')}}`
  }
  throw new InvestigationStoreError('INVESTIGATION_VALIDATION_FAILED')
}

function requestHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function createFingerprint(mutation: CreateInvestigationStoreInput): unknown {
  return mutation
}

function manageFingerprint(investigationId: string, mutation: ManageInvestigationStoreInput): unknown {
  return { investigationId, ...mutation }
}

function appendFingerprint(investigationId: string, mutation: AppendInvestigationRequest): unknown {
  return { investigationId, ...mutation }
}

function toInvestigation(row: typeof s.investigations.$inferSelect): Investigation {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    title: row.title,
    summary: row.summary,
    status: row.status,
    ownerUserId: row.ownerUserId,
    createdBy: row.createdBy,
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    resolvedAt: isoOrNull(row.resolvedAt),
    archivedAt: isoOrNull(row.archivedAt),
  }
}

function toTimelineEvent(row: typeof s.investigationTimeline.$inferSelect): InvestigationTimelineEvent {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    investigationId: row.investigationId,
    sequence: row.sequence,
    kind: row.kind as InvestigationTimelineEvent['kind'],
    actorUserId: row.actorUserId,
    at: iso(row.at),
    details: row.details as Record<string, InvestigationTimelineDetailValue>,
  }
}

async function readView(
  db: ReadDatabase,
  workspaceId: string,
  investigationId: string,
): Promise<StoredInvestigationView> {
  const [row] = await db
    .select()
    .from(s.investigations)
    .where(and(eq(s.investigations.workspaceId, workspaceId), eq(s.investigations.id, investigationId)))
    .limit(1)
  if (!row) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND')

  const [participants, timelineRows, attachmentRows, evidenceRows] = await Promise.all([
    db
      .select()
      .from(s.investigationParticipants)
      .where(
        and(
          eq(s.investigationParticipants.workspaceId, workspaceId),
          eq(s.investigationParticipants.investigationId, investigationId),
        ),
      )
      .orderBy(asc(s.investigationParticipants.userId)),
    db
      .select()
      .from(s.investigationTimeline)
      .where(
        and(
          eq(s.investigationTimeline.workspaceId, workspaceId),
          eq(s.investigationTimeline.investigationId, investigationId),
        ),
      )
      .orderBy(asc(s.investigationTimeline.sequence)),
    db
      .select()
      .from(s.investigationSignalAttachments)
      .where(
        and(
          eq(s.investigationSignalAttachments.workspaceId, workspaceId),
          eq(s.investigationSignalAttachments.investigationId, investigationId),
        ),
      ),
    db
      .select()
      .from(s.investigationEvidenceSnapshots)
      .where(
        and(
          eq(s.investigationEvidenceSnapshots.workspaceId, workspaceId),
          eq(s.investigationEvidenceSnapshots.investigationId, investigationId),
        ),
      )
      .orderBy(
        asc(s.investigationEvidenceSnapshots.attachmentId),
        asc(s.investigationEvidenceSnapshots.position),
      ),
  ])

  const evidenceByAttachment = new Map<string, unknown[]>()
  for (const evidence of evidenceRows) {
    const list = evidenceByAttachment.get(evidence.attachmentId) ?? []
    list.push(evidence.evidenceSnapshot)
    evidenceByAttachment.set(evidence.attachmentId, list)
  }
  const timelineSequence = new Map(timelineRows.map((event) => [event.id, event.sequence]))
  const signalAttachments = attachmentRows
    .map((attachment) => ({
      id: attachment.id,
      timelineEventId: attachment.timelineEventId,
      attachedBy: attachment.attachedBy,
      attachedAt: iso(attachment.attachedAt),
      signal: attachment.signalSnapshot,
      evidence: evidenceByAttachment.get(attachment.id) ?? [],
    }))
    .sort(
      (left, right) =>
        (timelineSequence.get(left.timelineEventId) ?? Number.MAX_SAFE_INTEGER) -
        (timelineSequence.get(right.timelineEventId) ?? Number.MAX_SAFE_INTEGER),
    )

  return {
    investigation: toInvestigation(row),
    participantUserIds: participants.map((participant) => participant.userId),
    timeline: timelineRows.map(toTimelineEvent),
    signalAttachments,
  }
}

async function activeWorkspaceMember(
  db: ReadDatabase,
  workspaceId: string,
  userId: string,
): Promise<boolean> {
  const [membership] = await db
    .select({ id: core.workspaceMemberships.id })
    .from(core.workspaceMemberships)
    .where(
      and(
        eq(core.workspaceMemberships.workspaceId, workspaceId),
        eq(core.workspaceMemberships.userId, userId),
        eq(core.workspaceMemberships.status, 'active'),
      ),
    )
    .limit(1)
  return membership !== undefined
}

function assertNonEmpty(value: string): void {
  if (value.trim().length === 0) throw new InvestigationStoreError('INVESTIGATION_VALIDATION_FAILED')
}

function assertVersion(baseVersion: number): void {
  if (!Number.isInteger(baseVersion) || baseVersion < 1)
    throw new InvestigationStoreError('INVESTIGATION_VALIDATION_FAILED')
}

export class DrizzleInvestigationStore {
  constructor(private readonly db: AeraDatabase) {}

  async list(workspaceId: string): Promise<StoredInvestigationSummary[]> {
    const [rows, participants] = await Promise.all([
      this.db
        .select()
        .from(s.investigations)
        .where(eq(s.investigations.workspaceId, workspaceId))
        .orderBy(desc(s.investigations.updatedAt), asc(s.investigations.id)),
      this.db
        .select({ investigationId: s.investigationParticipants.investigationId })
        .from(s.investigationParticipants)
        .where(eq(s.investigationParticipants.workspaceId, workspaceId)),
    ])
    const counts = new Map<string, number>()
    for (const participant of participants)
      counts.set(participant.investigationId, (counts.get(participant.investigationId) ?? 0) + 1)
    return rows.map((row) => ({
      investigation: toInvestigation(row),
      participantCount: counts.get(row.id) ?? 0,
    }))
  }

  get(workspaceId: string, investigationId: string): Promise<StoredInvestigationView> {
    return readView(this.db, workspaceId, investigationId)
  }

  findAppendReplay(input: {
    workspaceId: string
    investigationId: string
    actorId: string
    idempotencyKey: string
    mutation: AppendInvestigationRequest
  }): Promise<StoredInvestigationView | null> {
    return this.findReplay({
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      operation: investigationAppendOperation(input.investigationId, input.mutation.type),
      idempotencyKey: input.idempotencyKey,
      request: appendFingerprint(input.investigationId, input.mutation),
    })
  }

  create(input: {
    workspaceId: string
    actorId: string
    idempotencyKey: string
    mutation: CreateInvestigationStoreInput
    at: Date
  }): Promise<InvestigationStoreMutationResult> {
    assertNonEmpty(input.mutation.title)
    return this.withIdempotency(
      {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        operation: investigationCreateOperation(),
        idempotencyKey: input.idempotencyKey,
        request: createFingerprint(input.mutation),
      },
      async (tx) => {
        if (!(await activeWorkspaceMember(tx, input.workspaceId, input.actorId)))
          throw new InvestigationStoreError('INVESTIGATION_ACTIVE_MEMBER_REQUIRED')
        const investigationId = `inv_${randomUUID()}`
        const at = input.at.toISOString()
        await tx.insert(s.investigations).values({
          id: investigationId,
          workspaceId: input.workspaceId,
          title: input.mutation.title,
          summary: input.mutation.summary ?? null,
          ownerUserId: input.actorId,
          createdBy: input.actorId,
          createdAt: at,
          updatedAt: at,
        })
        await tx.insert(s.investigationTimeline).values({
          id: `inv_evt_${randomUUID()}`,
          workspaceId: input.workspaceId,
          investigationId,
          sequence: 1,
          kind: 'created',
          actorUserId: input.actorId,
          at,
          details: {},
        })
        await tx.insert(core.auditLog).values({
          id: `audit_${randomUUID()}`,
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          action: 'investigation_created',
          targetType: 'investigation',
          targetId: investigationId,
          at,
          details: { version: 1 },
        })
        return readView(tx, input.workspaceId, investigationId)
      },
    )
  }

  manage(input: {
    workspaceId: string
    investigationId: string
    actorId: string
    idempotencyKey: string
    mutation: ManageInvestigationStoreInput
    at: Date
  }): Promise<InvestigationStoreMutationResult> {
    assertVersion(input.mutation.baseVersion)
    const operation = investigationManageOperation(input.investigationId, input.mutation.type)
    return this.withIdempotency(
      {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        operation,
        idempotencyKey: input.idempotencyKey,
        request: manageFingerprint(input.investigationId, input.mutation),
      },
      async (tx) => {
        const current = await this.requireCurrent(tx, input.workspaceId, input.investigationId)
        if (current.version !== input.mutation.baseVersion)
          throw new InvestigationStoreError('INVESTIGATION_VERSION_CONFLICT', current.version)
        if (!investigationAllowsManagement(current.status))
          throw new InvestigationStoreError('INVESTIGATION_INVALID_STATE')

        const at = input.at.toISOString()
        const nextVersion = current.version + 1
        const events: Array<{
          kind: string
          details: Record<string, InvestigationTimelineDetailValue>
        }> = []
        const update: Partial<typeof s.investigations.$inferInsert> = {
          version: nextVersion,
          updatedAt: at,
        }
        let participantAction: (() => Promise<void>) | null = null

        switch (input.mutation.type) {
          case 'metadata': {
            const hasTitle = Object.prototype.hasOwnProperty.call(input.mutation, 'title')
            const hasSummary = Object.prototype.hasOwnProperty.call(input.mutation, 'summary')
            if (!hasTitle && !hasSummary)
              throw new InvestigationStoreError('INVESTIGATION_VALIDATION_FAILED')
            if (input.mutation.title !== undefined) assertNonEmpty(input.mutation.title)
            const changedFields: string[] = []
            if (hasTitle && input.mutation.title !== undefined && input.mutation.title !== current.title) {
              update.title = input.mutation.title
              changedFields.push('title')
            }
            if (hasSummary && (input.mutation.summary ?? null) !== current.summary) {
              update.summary = input.mutation.summary ?? null
              changedFields.push('summary')
            }
            if (changedFields.length === 0)
              throw new InvestigationStoreError('INVESTIGATION_INVALID_STATE')
            events.push({ kind: 'metadata_changed', details: { changedFields } })
            break
          }
          case 'owner': {
            assertNonEmpty(input.mutation.ownerUserId)
            if (input.mutation.ownerUserId === current.ownerUserId)
              throw new InvestigationStoreError('INVESTIGATION_INVALID_STATE')
            if (!(await activeWorkspaceMember(tx, input.workspaceId, input.mutation.ownerUserId)))
              throw new InvestigationStoreError('INVESTIGATION_ACTIVE_MEMBER_REQUIRED')
            update.ownerUserId = input.mutation.ownerUserId
            const [participant] = await tx
              .select({ userId: s.investigationParticipants.userId })
              .from(s.investigationParticipants)
              .where(
                and(
                  eq(s.investigationParticipants.workspaceId, input.workspaceId),
                  eq(s.investigationParticipants.investigationId, input.investigationId),
                  eq(s.investigationParticipants.userId, input.mutation.ownerUserId),
                ),
              )
              .limit(1)
            participantAction = async () => {
              if (!participant) return
              await tx
                .delete(s.investigationParticipants)
                .where(
                  and(
                    eq(s.investigationParticipants.workspaceId, input.workspaceId),
                    eq(s.investigationParticipants.investigationId, input.investigationId),
                    eq(s.investigationParticipants.userId, input.mutation.ownerUserId),
                  ),
                )
            }
            if (participant)
              events.push({
                kind: 'participant_removed',
                details: { userId: input.mutation.ownerUserId },
              })
            events.push({
              kind: 'owner_changed',
              details: { fromUserId: current.ownerUserId, toUserId: input.mutation.ownerUserId },
            })
            break
          }
          case 'participant_add': {
            assertNonEmpty(input.mutation.userId)
            if (input.mutation.userId === current.ownerUserId)
              throw new InvestigationStoreError('INVESTIGATION_OWNER_CANNOT_PARTICIPATE')
            if (!(await activeWorkspaceMember(tx, input.workspaceId, input.mutation.userId)))
              throw new InvestigationStoreError('INVESTIGATION_ACTIVE_MEMBER_REQUIRED')
            const [existing] = await tx
              .select({ userId: s.investigationParticipants.userId })
              .from(s.investigationParticipants)
              .where(
                and(
                  eq(s.investigationParticipants.workspaceId, input.workspaceId),
                  eq(s.investigationParticipants.investigationId, input.investigationId),
                  eq(s.investigationParticipants.userId, input.mutation.userId),
                ),
              )
              .limit(1)
            if (existing) throw new InvestigationStoreError('INVESTIGATION_INVALID_STATE')
            participantAction = async () => {
              await tx.insert(s.investigationParticipants).values({
                workspaceId: input.workspaceId,
                investigationId: input.investigationId,
                userId: input.mutation.userId,
                addedBy: input.actorId,
                addedAt: at,
              })
            }
            events.push({ kind: 'participant_added', details: { userId: input.mutation.userId } })
            break
          }
          case 'participant_remove': {
            assertNonEmpty(input.mutation.userId)
            const [existing] = await tx
              .select({ userId: s.investigationParticipants.userId })
              .from(s.investigationParticipants)
              .where(
                and(
                  eq(s.investigationParticipants.workspaceId, input.workspaceId),
                  eq(s.investigationParticipants.investigationId, input.investigationId),
                  eq(s.investigationParticipants.userId, input.mutation.userId),
                ),
              )
              .limit(1)
            if (!existing) throw new InvestigationStoreError('INVESTIGATION_INVALID_STATE')
            participantAction = async () => {
              await tx
                .delete(s.investigationParticipants)
                .where(
                  and(
                    eq(s.investigationParticipants.workspaceId, input.workspaceId),
                    eq(s.investigationParticipants.investigationId, input.investigationId),
                    eq(s.investigationParticipants.userId, input.mutation.userId),
                  ),
                )
            }
            events.push({ kind: 'participant_removed', details: { userId: input.mutation.userId } })
            break
          }
          case 'resolve': {
            assertNonEmpty(input.mutation.conclusion)
            this.assertTransition(current.status, 'resolved')
            update.status = 'resolved'
            update.resolvedAt = at
            update.archivedAt = null
            events.push(
              { kind: 'status_changed', details: { from: current.status, to: 'resolved' } },
              { kind: 'conclusion_recorded', details: { conclusion: input.mutation.conclusion } },
            )
            break
          }
          case 'reopen': {
            this.assertTransition(current.status, 'open')
            update.status = 'open'
            update.resolvedAt = null
            update.archivedAt = null
            events.push({ kind: 'status_changed', details: { from: current.status, to: 'open' } })
            break
          }
          case 'archive': {
            this.assertTransition(current.status, 'archived')
            update.status = 'archived'
            update.archivedAt = at
            events.push({ kind: 'status_changed', details: { from: current.status, to: 'archived' } })
            break
          }
        }

        const [updated] = await tx
          .update(s.investigations)
          .set(update)
          .where(
            and(
              eq(s.investigations.workspaceId, input.workspaceId),
              eq(s.investigations.id, input.investigationId),
              eq(s.investigations.version, input.mutation.baseVersion),
            ),
          )
          .returning()
        if (!updated) {
          const latest = await this.requireCurrent(tx, input.workspaceId, input.investigationId)
          throw new InvestigationStoreError('INVESTIGATION_VERSION_CONFLICT', latest.version)
        }

        if (participantAction) await participantAction()
        await this.appendTimelineEvents(tx, input.workspaceId, input.investigationId, input.actorId, at, events)
        await tx.insert(core.auditLog).values({
          id: `audit_${randomUUID()}`,
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          action: 'investigation_changed',
          targetType: 'investigation',
          targetId: input.investigationId,
          at,
          details: { mutation: input.mutation.type, version: nextVersion },
        })
        return readView(tx, input.workspaceId, input.investigationId)
      },
    )
  }

  append(input: {
    workspaceId: string
    investigationId: string
    actorId: string
    idempotencyKey: string
    mutation: AppendInvestigationStoreInput
    at: Date
  }): Promise<InvestigationStoreMutationResult> {
    assertVersion(input.mutation.baseVersion)
    const request: AppendInvestigationRequest =
      input.mutation.type === 'signal'
        ? {
            type: 'signal',
            baseVersion: input.mutation.baseVersion,
            signalId: input.mutation.signalId,
            period: input.mutation.period,
          }
        : input.mutation
    const operation = investigationAppendOperation(input.investigationId, request.type)
    return this.withIdempotency(
      {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        operation,
        idempotencyKey: input.idempotencyKey,
        request: appendFingerprint(input.investigationId, request),
      },
      async (tx) => {
        const current = await this.requireCurrent(tx, input.workspaceId, input.investigationId)
        if (current.version !== input.mutation.baseVersion)
          throw new InvestigationStoreError('INVESTIGATION_VERSION_CONFLICT', current.version)
        if (!investigationAllowsContribution(current.status))
          throw new InvestigationStoreError('INVESTIGATION_INVALID_STATE')
        if (input.mutation.type === 'note') assertNonEmpty(input.mutation.text)
        else {
          assertNonEmpty(input.mutation.signalId)
          const seen = new Set<string>()
          for (const evidence of input.mutation.evidenceSnapshots) {
            assertNonEmpty(evidence.evidenceId)
            if (seen.has(evidence.evidenceId))
              throw new InvestigationStoreError('INVESTIGATION_VALIDATION_FAILED')
            seen.add(evidence.evidenceId)
          }
        }

        const at = input.at.toISOString()
        const nextVersion = current.version + 1
        const [updated] = await tx
          .update(s.investigations)
          .set({ version: nextVersion, updatedAt: at })
          .where(
            and(
              eq(s.investigations.workspaceId, input.workspaceId),
              eq(s.investigations.id, input.investigationId),
              eq(s.investigations.version, input.mutation.baseVersion),
            ),
          )
          .returning({ version: s.investigations.version })
        if (!updated) {
          const latest = await this.requireCurrent(tx, input.workspaceId, input.investigationId)
          throw new InvestigationStoreError('INVESTIGATION_VERSION_CONFLICT', latest.version)
        }

        const sequence = await this.nextSequence(tx, input.workspaceId, input.investigationId)
        const eventId = `inv_evt_${randomUUID()}`
        if (input.mutation.type === 'note') {
          await tx.insert(s.investigationTimeline).values({
            id: eventId,
            workspaceId: input.workspaceId,
            investigationId: input.investigationId,
            sequence,
            kind: 'note_added',
            actorUserId: input.actorId,
            at,
            details: { text: input.mutation.text },
          })
        } else {
          const attachmentId = `inv_att_${randomUUID()}`
          await tx.insert(s.investigationTimeline).values({
            id: eventId,
            workspaceId: input.workspaceId,
            investigationId: input.investigationId,
            sequence,
            kind: 'signal_attached',
            actorUserId: input.actorId,
            at,
            details: { attachmentId, signalId: input.mutation.signalId },
          })
          await tx.insert(s.investigationSignalAttachments).values({
            id: attachmentId,
            workspaceId: input.workspaceId,
            investigationId: input.investigationId,
            timelineEventId: eventId,
            signalId: input.mutation.signalId,
            signalSnapshot: input.mutation.signalSnapshot,
            attachedBy: input.actorId,
            attachedAt: at,
          })
          if (input.mutation.evidenceSnapshots.length > 0) {
            await tx.insert(s.investigationEvidenceSnapshots).values(
              input.mutation.evidenceSnapshots.map((evidence, position) => ({
                workspaceId: input.workspaceId,
                investigationId: input.investigationId,
                attachmentId,
                evidenceId: evidence.evidenceId,
                position,
                evidenceSnapshot: evidence.snapshot,
              })),
            )
          }
        }

        await tx.insert(core.auditLog).values({
          id: `audit_${randomUUID()}`,
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          action: 'investigation_timeline_appended',
          targetType: 'investigation',
          targetId: input.investigationId,
          at,
          details: { contribution: input.mutation.type, version: nextVersion },
        })
        return readView(tx, input.workspaceId, input.investigationId)
      },
    )
  }

  private async findReplay(input: {
    workspaceId: string
    actorId: string
    operation: string
    idempotencyKey: string
    request: unknown
  }): Promise<StoredInvestigationView | null> {
    assertNonEmpty(input.idempotencyKey)
    const hash = requestHash(input.request)
    const [stored] = await this.db
      .select()
      .from(s.investigationMutations)
      .where(
        and(
          eq(s.investigationMutations.workspaceId, input.workspaceId),
          eq(s.investigationMutations.actorId, input.actorId),
          eq(s.investigationMutations.operation, input.operation),
          eq(s.investigationMutations.idempotencyKey, input.idempotencyKey),
        ),
      )
      .limit(1)
    if (!stored) return null
    if (stored.requestHash !== hash)
      throw new InvestigationStoreError('INVESTIGATION_IDEMPOTENCY_CONFLICT')
    return stored.result as StoredInvestigationView
  }

  private async withIdempotency(
    identity: {
      workspaceId: string
      actorId: string
      operation: string
      idempotencyKey: string
      request: unknown
    },
    mutate: (tx: WriteDatabase) => Promise<StoredInvestigationView>,
  ): Promise<InvestigationStoreMutationResult> {
    assertNonEmpty(identity.idempotencyKey)
    const hash = requestHash(identity.request)
    const lockKey = `investigations:${identity.workspaceId}:${identity.actorId}:${identity.operation}:${identity.idempotencyKey}`
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
      const [stored] = await tx
        .select()
        .from(s.investigationMutations)
        .where(
          and(
            eq(s.investigationMutations.workspaceId, identity.workspaceId),
            eq(s.investigationMutations.actorId, identity.actorId),
            eq(s.investigationMutations.operation, identity.operation),
            eq(s.investigationMutations.idempotencyKey, identity.idempotencyKey),
          ),
        )
        .limit(1)
      if (stored) {
        if (stored.requestHash !== hash)
          throw new InvestigationStoreError('INVESTIGATION_IDEMPOTENCY_CONFLICT')
        return { view: stored.result as StoredInvestigationView, replayed: true }
      }

      const view = await mutate(tx)
      await tx.insert(s.investigationMutations).values({
        workspaceId: identity.workspaceId,
        actorId: identity.actorId,
        operation: identity.operation,
        idempotencyKey: identity.idempotencyKey,
        requestHash: hash,
        result: view,
      })
      return { view, replayed: false }
    })
  }

  private async requireCurrent(
    db: ReadDatabase,
    workspaceId: string,
    investigationId: string,
  ): Promise<Investigation> {
    const [row] = await db
      .select()
      .from(s.investigations)
      .where(and(eq(s.investigations.workspaceId, workspaceId), eq(s.investigations.id, investigationId)))
      .limit(1)
    if (!row) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND')
    return toInvestigation(row)
  }

  private assertTransition(from: Investigation['status'], to: Investigation['status']): void {
    try {
      assertInvestigationTransition(from, to)
    } catch {
      throw new InvestigationStoreError('INVESTIGATION_INVALID_STATE')
    }
  }

  private async nextSequence(
    db: ReadDatabase,
    workspaceId: string,
    investigationId: string,
  ): Promise<number> {
    const [last] = await db
      .select({ sequence: s.investigationTimeline.sequence })
      .from(s.investigationTimeline)
      .where(
        and(
          eq(s.investigationTimeline.workspaceId, workspaceId),
          eq(s.investigationTimeline.investigationId, investigationId),
        ),
      )
      .orderBy(desc(s.investigationTimeline.sequence))
      .limit(1)
    return (last?.sequence ?? 0) + 1
  }

  private async appendTimelineEvents(
    db: WriteDatabase,
    workspaceId: string,
    investigationId: string,
    actorId: string,
    at: string,
    events: readonly {
      kind: string
      details: Record<string, InvestigationTimelineDetailValue>
    }[],
  ): Promise<void> {
    if (events.length === 0) return
    const start = await this.nextSequence(db, workspaceId, investigationId)
    await db.insert(s.investigationTimeline).values(
      events.map((event, index) => ({
        id: `inv_evt_${randomUUID()}`,
        workspaceId,
        investigationId,
        sequence: start + index,
        kind: event.kind,
        actorUserId: actorId,
        at,
        details: event.details,
      })),
    )
  }
}
