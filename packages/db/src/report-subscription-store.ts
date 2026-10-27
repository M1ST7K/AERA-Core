import type {
  ReportDelivery,
  ReportDeliveryError,
  ReportDeliveryStatus,
  ReportSubscription,
} from '@aera/domain'
import { and, asc, desc, eq, gte, inArray, isNotNull, lte, or, sql } from 'drizzle-orm'
import * as s from './schema'
import type { AeraDatabase } from './store'

export type ReportClaim = { now: string; leaseOwner: string; leaseUntil: string; limit: number }

export type ReportDeliveryOutcome = {
  status: Extract<ReportDeliveryStatus, 'pending' | 'sent' | 'failed' | 'skipped'>
  errorCode: ReportDeliveryError | null
  providerMessageId: string | null
  nextAttemptAt: string
  at: string
}

export type ScheduleResult = 'scheduled' | 'duplicate' | 'stale'

/** Fields the scheduler owns; a concurrent user edit of the schedule or slice is never undone. */
export type ReportSubscriptionPatch = Partial<
  Pick<
    ReportSubscription,
    | 'status'
    | 'invalidReason'
    | 'nextRunAt'
    | 'lastSuccessfulDeliveryAt'
    | 'lastFailureAt'
    | 'lastError'
  >
>

/**
 * Durable state of report subscriptions and their per-slot deliveries. Every method is scoped
 * by workspace except `dueWorkspaces`, which only names workspaces the scheduler should visit.
 */
export interface ReportSubscriptionStore {
  insert(subscription: ReportSubscription): Promise<void>
  update(subscription: ReportSubscription): Promise<void>
  patch(workspaceId: string, id: string, patch: ReportSubscriptionPatch): Promise<void>
  get(workspaceId: string, id: string): Promise<ReportSubscription | null>
  list(workspaceId: string): Promise<ReportSubscription[]>
  delete(workspaceId: string, id: string): Promise<boolean>
  dueWorkspaces(now: string, limit: number): Promise<string[]>
  dueSubscriptions(workspaceId: string, now: string, limit: number): Promise<ReportSubscription[]>
  /**
   * Records `slot` for a subscription whose `nextRunAt` is still `expectedNextRunAt` and moves
   * it to `nextRunAt`. A slot already recorded by another worker is a `duplicate`.
   */
  scheduleSlot(input: {
    workspaceId: string
    subscriptionId: string
    expectedNextRunAt: string
    nextRunAt: string
    delivery: ReportDelivery
  }): Promise<ScheduleResult>
  /** Pending deliveries that are due and claimed deliveries whose lease expired before sending. */
  claimDeliveries(workspaceId: string, claim: ReportClaim): Promise<ReportDelivery[]>
  /** Deliveries whose sender stopped mid-send: the outcome is unknown, so they are not resent. */
  abandonUnknown(workspaceId: string, now: string): Promise<ReportDelivery[]>
  markSending(workspaceId: string, id: string, leaseOwner: string, at: string): Promise<boolean>
  finishDelivery(
    workspaceId: string,
    id: string,
    leaseOwner: string,
    outcome: ReportDeliveryOutcome,
  ): Promise<boolean>
  countSentSince(workspaceId: string, since: string): Promise<number>
  listDeliveries(
    workspaceId: string,
    subscriptionId: string,
    limit: number,
  ): Promise<ReportDelivery[]>
}

const iso = (value: string | null) => (value === null ? null : new Date(value).toISOString())

function sameInstant(a: string | null, b: string | null) {
  return iso(a) === iso(b)
}

export class MemoryReportSubscriptionStore implements ReportSubscriptionStore {
  private readonly subscriptions = new Map<string, ReportSubscription>()
  private readonly deliveries = new Map<string, ReportDelivery>()

  private sub(workspaceId: string, id: string) {
    const row = this.subscriptions.get(id)
    return row && row.workspaceId === workspaceId ? row : undefined
  }

  async insert(subscription: ReportSubscription) {
    if (this.subscriptions.has(subscription.id)) throw new Error('DUPLICATE_ID')
    this.subscriptions.set(subscription.id, { ...subscription })
  }
  async update(subscription: ReportSubscription) {
    if (this.sub(subscription.workspaceId, subscription.id))
      this.subscriptions.set(subscription.id, { ...subscription })
  }
  async patch(workspaceId: string, id: string, patch: ReportSubscriptionPatch) {
    const row = this.sub(workspaceId, id)
    if (row) this.subscriptions.set(id, { ...row, ...patch })
  }
  async get(workspaceId: string, id: string) {
    const row = this.sub(workspaceId, id)
    return row ? { ...row } : null
  }
  async list(workspaceId: string) {
    return [...this.subscriptions.values()]
      .filter((row) => row.workspaceId === workspaceId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((row) => ({ ...row }))
  }
  async delete(workspaceId: string, id: string) {
    if (!this.sub(workspaceId, id)) return false
    this.subscriptions.delete(id)
    for (const [key, delivery] of this.deliveries)
      if (delivery.subscriptionId === id) this.deliveries.delete(key)
    return true
  }
  async dueWorkspaces(now: string, limit: number) {
    const ids = new Set<string>()
    for (const row of this.subscriptions.values())
      if (row.enabled && row.status === 'active' && row.nextRunAt && row.nextRunAt <= now)
        ids.add(row.workspaceId)
    for (const row of this.deliveries.values()) if (this.open(row, now)) ids.add(row.workspaceId)
    return [...ids].sort().slice(0, limit)
  }
  private open(row: ReportDelivery, now: string) {
    if (row.status === 'pending') return row.nextAttemptAt <= now
    if (row.status === 'claimed' || row.status === 'sending')
      return row.leaseExpiresAt !== null && row.leaseExpiresAt <= now
    return false
  }
  async dueSubscriptions(workspaceId: string, now: string, limit: number) {
    return [...this.subscriptions.values()]
      .filter(
        (row) =>
          row.workspaceId === workspaceId &&
          row.enabled &&
          row.status === 'active' &&
          row.nextRunAt !== null &&
          row.nextRunAt <= now,
      )
      .sort((a, b) => a.nextRunAt!.localeCompare(b.nextRunAt!))
      .slice(0, limit)
      .map((row) => ({ ...row }))
  }
  async scheduleSlot(input: Parameters<ReportSubscriptionStore['scheduleSlot']>[0]) {
    const row = this.sub(input.workspaceId, input.subscriptionId)
    if (!row || !sameInstant(row.nextRunAt, input.expectedNextRunAt)) return 'stale' as const
    const duplicate = [...this.deliveries.values()].some(
      (d) => d.subscriptionId === input.subscriptionId && d.slot === input.delivery.slot,
    )
    if (!duplicate) this.deliveries.set(input.delivery.id, { ...input.delivery })
    this.subscriptions.set(row.id, {
      ...row,
      nextRunAt: input.nextRunAt,
      lastScheduledSlot: input.delivery.slot,
      updatedAt: input.delivery.createdAt,
    })
    return duplicate ? ('duplicate' as const) : ('scheduled' as const)
  }
  async claimDeliveries(workspaceId: string, claim: ReportClaim) {
    const rows = [...this.deliveries.values()]
      .filter(
        (row) =>
          row.workspaceId === workspaceId &&
          ((row.status === 'pending' && row.nextAttemptAt <= claim.now) ||
            (row.status === 'claimed' &&
              row.leaseExpiresAt !== null &&
              row.leaseExpiresAt <= claim.now)),
      )
      .sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt) || a.id.localeCompare(b.id))
      .slice(0, Math.max(0, claim.limit))
    return rows.map((row) => {
      const next: ReportDelivery = {
        ...row,
        status: 'claimed',
        attempts: row.attempts + 1,
        leaseOwner: claim.leaseOwner,
        leaseExpiresAt: claim.leaseUntil,
        updatedAt: claim.now,
      }
      this.deliveries.set(row.id, next)
      return { ...next }
    })
  }
  async abandonUnknown(workspaceId: string, now: string) {
    const out: ReportDelivery[] = []
    for (const row of this.deliveries.values()) {
      if (
        row.workspaceId !== workspaceId ||
        row.status !== 'sending' ||
        row.leaseExpiresAt === null ||
        row.leaseExpiresAt > now
      )
        continue
      const next: ReportDelivery = {
        ...row,
        status: 'failed',
        errorCode: 'DELIVERY_OUTCOME_UNKNOWN',
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: now,
      }
      this.deliveries.set(row.id, next)
      out.push({ ...next })
    }
    return out
  }
  async markSending(workspaceId: string, id: string, leaseOwner: string, at: string) {
    const row = this.deliveries.get(id)
    if (!row || row.workspaceId !== workspaceId) return false
    if (row.status !== 'claimed' || row.leaseOwner !== leaseOwner) return false
    this.deliveries.set(id, { ...row, status: 'sending', updatedAt: at })
    return true
  }
  async finishDelivery(
    workspaceId: string,
    id: string,
    leaseOwner: string,
    outcome: ReportDeliveryOutcome,
  ) {
    const row = this.deliveries.get(id)
    if (!row || row.workspaceId !== workspaceId) return false
    if ((row.status !== 'claimed' && row.status !== 'sending') || row.leaseOwner !== leaseOwner)
      return false
    this.deliveries.set(id, {
      ...row,
      status: outcome.status,
      errorCode: outcome.errorCode,
      providerMessageId: outcome.providerMessageId,
      nextAttemptAt: outcome.nextAttemptAt,
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: outcome.at,
      sentAt: outcome.status === 'sent' ? outcome.at : null,
    })
    return true
  }
  async countSentSince(workspaceId: string, since: string) {
    return [...this.deliveries.values()].filter(
      (row) =>
        row.workspaceId === workspaceId && row.status === 'sent' && (row.sentAt ?? '') >= since,
    ).length
  }
  async listDeliveries(workspaceId: string, subscriptionId: string, limit: number) {
    return [...this.deliveries.values()]
      .filter((row) => row.workspaceId === workspaceId && row.subscriptionId === subscriptionId)
      .sort((a, b) => b.slot.localeCompare(a.slot))
      .slice(0, limit)
      .map((row) => ({ ...row }))
  }
}

type SubscriptionRow = typeof s.reportSubscriptions.$inferSelect
type DeliveryRow = typeof s.reportDeliveries.$inferSelect

function toSubscription(row: SubscriptionRow): ReportSubscription {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ownerUserId: row.ownerUserId,
    name: row.name,
    sliceType: row.sliceType as ReportSubscription['sliceType'],
    sliceId: row.sliceId,
    frequency: row.frequency as ReportSubscription['frequency'],
    localTime: row.localTime,
    timezone: row.timezone,
    weekday: row.weekday,
    dayOfMonth: row.dayOfMonth,
    deliveryChannel: row.deliveryChannel as ReportSubscription['deliveryChannel'],
    recipientUserId: row.recipientUserId,
    enabled: row.enabled,
    status: row.status as ReportSubscription['status'],
    invalidReason: row.invalidReason as ReportSubscription['invalidReason'],
    nextRunAt: iso(row.nextRunAt),
    lastScheduledSlot: iso(row.lastScheduledSlot),
    lastSuccessfulDeliveryAt: iso(row.lastSuccessfulDeliveryAt),
    lastFailureAt: iso(row.lastFailureAt),
    lastError: row.lastError as ReportSubscription['lastError'],
    createdAt: iso(row.createdAt)!,
    updatedAt: iso(row.updatedAt)!,
  }
}

function toDelivery(row: DeliveryRow): ReportDelivery {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    subscriptionId: row.subscriptionId,
    slot: iso(row.slot)!,
    status: row.status as ReportDeliveryStatus,
    attempts: row.attempts,
    nextAttemptAt: iso(row.nextAttemptAt)!,
    leaseOwner: row.leaseOwner,
    leaseExpiresAt: iso(row.leaseExpiresAt),
    providerMessageId: row.providerMessageId,
    errorCode: row.errorCode as ReportDeliveryError | null,
    createdAt: iso(row.createdAt)!,
    updatedAt: iso(row.updatedAt)!,
    sentAt: iso(row.sentAt),
  }
}

export class DrizzleReportSubscriptionStore implements ReportSubscriptionStore {
  constructor(private readonly db: AeraDatabase) {}

  async insert(subscription: ReportSubscription) {
    await this.db.insert(s.reportSubscriptions).values(subscription)
  }
  async update(subscription: ReportSubscription) {
    const { id, workspaceId, ...rest } = subscription
    await this.db
      .update(s.reportSubscriptions)
      .set(rest)
      .where(
        and(eq(s.reportSubscriptions.workspaceId, workspaceId), eq(s.reportSubscriptions.id, id)),
      )
  }
  async patch(workspaceId: string, id: string, patch: ReportSubscriptionPatch) {
    if (Object.keys(patch).length === 0) return
    await this.db
      .update(s.reportSubscriptions)
      .set(patch)
      .where(
        and(eq(s.reportSubscriptions.workspaceId, workspaceId), eq(s.reportSubscriptions.id, id)),
      )
  }
  async get(workspaceId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(s.reportSubscriptions)
      .where(
        and(eq(s.reportSubscriptions.workspaceId, workspaceId), eq(s.reportSubscriptions.id, id)),
      )
    return row ? toSubscription(row) : null
  }
  async list(workspaceId: string) {
    const rows = await this.db
      .select()
      .from(s.reportSubscriptions)
      .where(eq(s.reportSubscriptions.workspaceId, workspaceId))
      .orderBy(asc(s.reportSubscriptions.createdAt), asc(s.reportSubscriptions.id))
    return rows.map(toSubscription)
  }
  async delete(workspaceId: string, id: string) {
    const rows = await this.db
      .delete(s.reportSubscriptions)
      .where(
        and(eq(s.reportSubscriptions.workspaceId, workspaceId), eq(s.reportSubscriptions.id, id)),
      )
      .returning({ id: s.reportSubscriptions.id })
    return rows.length > 0
  }
  async dueWorkspaces(now: string, limit: number) {
    const subs = this.db
      .selectDistinct({ workspaceId: s.reportSubscriptions.workspaceId })
      .from(s.reportSubscriptions)
      .where(
        and(
          eq(s.reportSubscriptions.enabled, true),
          eq(s.reportSubscriptions.status, 'active'),
          lte(s.reportSubscriptions.nextRunAt, now),
        ),
      )
    const deliveries = this.db
      .selectDistinct({ workspaceId: s.reportDeliveries.workspaceId })
      .from(s.reportDeliveries)
      .where(
        or(
          and(eq(s.reportDeliveries.status, 'pending'), lte(s.reportDeliveries.nextAttemptAt, now)),
          and(
            inArray(s.reportDeliveries.status, ['claimed', 'sending']),
            lte(s.reportDeliveries.leaseExpiresAt, now),
          ),
        ),
      )
    const [a, b] = await Promise.all([subs, deliveries])
    return [...new Set([...a, ...b].map((row) => row.workspaceId))].sort().slice(0, limit)
  }
  async dueSubscriptions(workspaceId: string, now: string, limit: number) {
    const rows = await this.db
      .select()
      .from(s.reportSubscriptions)
      .where(
        and(
          eq(s.reportSubscriptions.workspaceId, workspaceId),
          eq(s.reportSubscriptions.enabled, true),
          eq(s.reportSubscriptions.status, 'active'),
          lte(s.reportSubscriptions.nextRunAt, now),
        ),
      )
      .orderBy(asc(s.reportSubscriptions.nextRunAt))
      .limit(limit)
    return rows.map(toSubscription)
  }
  async scheduleSlot(input: Parameters<ReportSubscriptionStore['scheduleSlot']>[0]) {
    return this.db.transaction(async (tx) => {
      const moved = await tx
        .update(s.reportSubscriptions)
        .set({
          nextRunAt: input.nextRunAt,
          lastScheduledSlot: input.delivery.slot,
          updatedAt: input.delivery.createdAt,
        })
        .where(
          and(
            eq(s.reportSubscriptions.workspaceId, input.workspaceId),
            eq(s.reportSubscriptions.id, input.subscriptionId),
            eq(s.reportSubscriptions.nextRunAt, input.expectedNextRunAt),
          ),
        )
        .returning({ id: s.reportSubscriptions.id })
      if (moved.length === 0) return 'stale' as const
      const inserted = await tx
        .insert(s.reportDeliveries)
        .values(input.delivery)
        .onConflictDoNothing({
          target: [s.reportDeliveries.subscriptionId, s.reportDeliveries.slot],
        })
        .returning({ id: s.reportDeliveries.id })
      return inserted.length > 0 ? ('scheduled' as const) : ('duplicate' as const)
    })
  }
  async claimDeliveries(workspaceId: string, claim: ReportClaim) {
    if (claim.limit <= 0) return []
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: s.reportDeliveries.id })
        .from(s.reportDeliveries)
        .where(
          and(
            eq(s.reportDeliveries.workspaceId, workspaceId),
            or(
              and(
                eq(s.reportDeliveries.status, 'pending'),
                lte(s.reportDeliveries.nextAttemptAt, claim.now),
              ),
              and(
                eq(s.reportDeliveries.status, 'claimed'),
                lte(s.reportDeliveries.leaseExpiresAt, claim.now),
              ),
            ),
          ),
        )
        .orderBy(asc(s.reportDeliveries.nextAttemptAt), asc(s.reportDeliveries.id))
        .limit(claim.limit)
        .for('update', { skipLocked: true })
      if (rows.length === 0) return []
      const claimed = await tx
        .update(s.reportDeliveries)
        .set({
          status: 'claimed',
          attempts: sql`${s.reportDeliveries.attempts} + 1`,
          leaseOwner: claim.leaseOwner,
          leaseExpiresAt: claim.leaseUntil,
          updatedAt: claim.now,
        })
        .where(
          and(
            eq(s.reportDeliveries.workspaceId, workspaceId),
            inArray(
              s.reportDeliveries.id,
              rows.map((row) => row.id),
            ),
          ),
        )
        .returning()
      return claimed
        .map(toDelivery)
        .sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt) || a.id.localeCompare(b.id))
    })
  }
  async abandonUnknown(workspaceId: string, now: string) {
    const rows = await this.db
      .update(s.reportDeliveries)
      .set({
        status: 'failed',
        errorCode: 'DELIVERY_OUTCOME_UNKNOWN',
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(s.reportDeliveries.workspaceId, workspaceId),
          eq(s.reportDeliveries.status, 'sending'),
          isNotNull(s.reportDeliveries.leaseExpiresAt),
          lte(s.reportDeliveries.leaseExpiresAt, now),
        ),
      )
      .returning()
    return rows.map(toDelivery)
  }
  async markSending(workspaceId: string, id: string, leaseOwner: string, at: string) {
    const rows = await this.db
      .update(s.reportDeliveries)
      .set({ status: 'sending', updatedAt: at })
      .where(
        and(
          eq(s.reportDeliveries.workspaceId, workspaceId),
          eq(s.reportDeliveries.id, id),
          eq(s.reportDeliveries.status, 'claimed'),
          eq(s.reportDeliveries.leaseOwner, leaseOwner),
        ),
      )
      .returning({ id: s.reportDeliveries.id })
    return rows.length > 0
  }
  async finishDelivery(
    workspaceId: string,
    id: string,
    leaseOwner: string,
    outcome: ReportDeliveryOutcome,
  ) {
    const rows = await this.db
      .update(s.reportDeliveries)
      .set({
        status: outcome.status,
        errorCode: outcome.errorCode,
        providerMessageId: outcome.providerMessageId,
        nextAttemptAt: outcome.nextAttemptAt,
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: outcome.at,
        sentAt: outcome.status === 'sent' ? outcome.at : null,
      })
      .where(
        and(
          eq(s.reportDeliveries.workspaceId, workspaceId),
          eq(s.reportDeliveries.id, id),
          inArray(s.reportDeliveries.status, ['claimed', 'sending']),
          eq(s.reportDeliveries.leaseOwner, leaseOwner),
        ),
      )
      .returning({ id: s.reportDeliveries.id })
    return rows.length > 0
  }
  async countSentSince(workspaceId: string, since: string) {
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(s.reportDeliveries)
      .where(
        and(
          eq(s.reportDeliveries.workspaceId, workspaceId),
          eq(s.reportDeliveries.status, 'sent'),
          gte(s.reportDeliveries.sentAt, since),
        ),
      )
    return Number(row?.count ?? 0)
  }
  async listDeliveries(workspaceId: string, subscriptionId: string, limit: number) {
    const rows = await this.db
      .select()
      .from(s.reportDeliveries)
      .where(
        and(
          eq(s.reportDeliveries.workspaceId, workspaceId),
          eq(s.reportDeliveries.subscriptionId, subscriptionId),
        ),
      )
      .orderBy(desc(s.reportDeliveries.slot))
      .limit(limit)
    return rows.map(toDelivery)
  }
}
