import type {
  AskAeraHistoryStore,
  AskAeraMessageRecord,
  AskAeraMessageRole,
  AskPendingActionRecord,
  AskPendingActionStore,
  IdempotencyClaim,
  IdempotencyStore,
  RateWindowStore,
} from '@aera/domain'
import { and, desc, eq, gt, lt, lte, sql } from 'drizzle-orm'
import {
  askAeraMessages,
  askPendingActions,
  requestIdempotency,
  requestRateWindows,
} from './onboarding-schema'
import type { AeraDatabase } from './store'

type Row = typeof askAeraMessages.$inferSelect

function toRecord(row: Row): AskAeraMessageRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    sessionId: row.sessionId,
    role: row.role as AskAeraMessageRole,
    text: row.text,
    kind: row.kind,
    blocks: Array.isArray(row.blocks) ? (row.blocks as unknown[]) : null,
    createdAt: new Date(row.createdAt).toISOString(),
  }
}

export class DrizzleAskAeraHistoryStore implements AskAeraHistoryStore {
  constructor(private readonly db: AeraDatabase) {}

  async append(records: readonly AskAeraMessageRecord[]): Promise<void> {
    if (records.length === 0) return
    await this.db
      .insert(askAeraMessages)
      .values(records.map((record) => ({ ...record, blocks: record.blocks ?? null })))
  }

  async listRecent(
    workspaceId: string,
    userId: string,
    limit: number,
  ): Promise<AskAeraMessageRecord[]> {
    const rows = await this.db
      .select()
      .from(askAeraMessages)
      .where(and(eq(askAeraMessages.workspaceId, workspaceId), eq(askAeraMessages.userId, userId)))
      .orderBy(desc(askAeraMessages.createdAt), desc(askAeraMessages.id))
      .limit(limit)
    return rows.map(toRecord).reverse()
  }

  async listSession(
    workspaceId: string,
    userId: string,
    sessionId: string,
    limit: number,
  ): Promise<AskAeraMessageRecord[]> {
    const rows = await this.db
      .select()
      .from(askAeraMessages)
      .where(
        and(
          eq(askAeraMessages.workspaceId, workspaceId),
          eq(askAeraMessages.userId, userId),
          eq(askAeraMessages.sessionId, sessionId),
        ),
      )
      .orderBy(desc(askAeraMessages.createdAt), desc(askAeraMessages.id))
      .limit(limit)
    return rows.map(toRecord).reverse()
  }
}

export class MemoryAskAeraHistoryStore implements AskAeraHistoryStore {
  private readonly rows: AskAeraMessageRecord[] = []

  async append(records: readonly AskAeraMessageRecord[]): Promise<void> {
    this.rows.push(...records)
  }

  async listRecent(
    workspaceId: string,
    userId: string,
    limit: number,
  ): Promise<AskAeraMessageRecord[]> {
    return this.rows
      .filter((row) => row.workspaceId === workspaceId && row.userId === userId)
      .slice(-limit)
  }

  async listSession(
    workspaceId: string,
    userId: string,
    sessionId: string,
    limit: number,
  ): Promise<AskAeraMessageRecord[]> {
    return this.rows
      .filter(
        (row) =>
          row.workspaceId === workspaceId && row.userId === userId && row.sessionId === sessionId,
      )
      .slice(-limit)
  }
}

// ── Ask pending actions (ADR-025 step 7) ──────────────────────────────────────────────────────

type ActionRow = typeof askPendingActions.$inferSelect
const iso = (value: string | null) => (value === null ? null : new Date(value).toISOString())

function toAction(row: ActionRow): AskPendingActionRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    actorId: row.actorId,
    sessionId: row.sessionId,
    tool: row.tool,
    risk: row.risk === 'T2' ? 'T2' : 'T1',
    args: row.args as Record<string, unknown>,
    argsHash: row.argsHash,
    preview: row.preview as Record<string, unknown>,
    status: row.status as AskPendingActionRecord['status'],
    createdAt: new Date(row.createdAt).toISOString(),
    expiresAt: new Date(row.expiresAt).toISOString(),
    decidedAt: iso(row.decidedAt),
    result: (row.result as Record<string, unknown> | null) ?? null,
    failure: row.failure,
  }
}

export class DrizzleAskPendingActionStore implements AskPendingActionStore {
  constructor(private readonly db: AeraDatabase) {}

  async create(record: AskPendingActionRecord): Promise<void> {
    await this.db.insert(askPendingActions).values({ ...record })
  }

  async get(workspaceId: string, id: string): Promise<AskPendingActionRecord | null> {
    const [row] = await this.db
      .select()
      .from(askPendingActions)
      .where(and(eq(askPendingActions.workspaceId, workspaceId), eq(askPendingActions.id, id)))
      .limit(1)
    return row ? toAction(row) : null
  }

  async claim(input: Parameters<AskPendingActionStore['claim']>[0]) {
    // One UPDATE … WHERE status = 'proposed' … RETURNING: two confirmations cannot both win.
    const [row] = await this.db
      .update(askPendingActions)
      .set({ status: 'confirmed', decidedAt: input.now })
      .where(
        and(
          eq(askPendingActions.workspaceId, input.workspaceId),
          eq(askPendingActions.id, input.id),
          eq(askPendingActions.status, 'proposed'),
          eq(askPendingActions.actorId, input.actorId),
          eq(askPendingActions.sessionId, input.sessionId),
          eq(askPendingActions.argsHash, input.argsHash),
          gt(askPendingActions.expiresAt, input.now),
        ),
      )
      .returning()
    return row ? toAction(row) : null
  }

  async close(input: Parameters<AskPendingActionStore['close']>[0]) {
    const [row] = await this.db
      .update(askPendingActions)
      .set({ status: input.status, decidedAt: input.now })
      .where(
        and(
          eq(askPendingActions.workspaceId, input.workspaceId),
          eq(askPendingActions.id, input.id),
          eq(askPendingActions.status, 'proposed'),
          eq(askPendingActions.actorId, input.actorId),
        ),
      )
      .returning()
    return row ? toAction(row) : null
  }

  async finish(...[workspaceId, id, outcome]: Parameters<AskPendingActionStore['finish']>) {
    await this.db
      .update(askPendingActions)
      .set({
        status: outcome.status,
        result: outcome.result ?? null,
        failure: outcome.failure ?? null,
      })
      .where(and(eq(askPendingActions.workspaceId, workspaceId), eq(askPendingActions.id, id)))
  }
}

export class MemoryAskPendingActionStore implements AskPendingActionStore {
  private readonly rows = new Map<string, AskPendingActionRecord>()

  async create(record: AskPendingActionRecord): Promise<void> {
    this.rows.set(record.id, { ...record })
  }

  async get(workspaceId: string, id: string) {
    const row = this.rows.get(id)
    return row && row.workspaceId === workspaceId ? { ...row } : null
  }

  async claim(input: Parameters<AskPendingActionStore['claim']>[0]) {
    const row = this.rows.get(input.id)
    if (
      !row ||
      row.workspaceId !== input.workspaceId ||
      row.status !== 'proposed' ||
      row.actorId !== input.actorId ||
      row.sessionId !== input.sessionId ||
      row.argsHash !== input.argsHash ||
      row.expiresAt <= input.now
    )
      return null
    row.status = 'confirmed'
    row.decidedAt = input.now
    return { ...row }
  }

  async close(input: Parameters<AskPendingActionStore['close']>[0]) {
    const row = this.rows.get(input.id)
    if (
      !row ||
      row.workspaceId !== input.workspaceId ||
      row.status !== 'proposed' ||
      row.actorId !== input.actorId
    )
      return null
    row.status = input.status
    row.decidedAt = input.now
    return { ...row }
  }

  async finish(...[workspaceId, id, outcome]: Parameters<AskPendingActionStore['finish']>) {
    const row = this.rows.get(id)
    if (!row || row.workspaceId !== workspaceId) return
    row.status = outcome.status
    row.result = outcome.result ?? null
    row.failure = outcome.failure ?? null
  }
}

// ── Request guards shared by every API instance ─────────────────────────────────────────────

/** Windows older than this are deleted now and then; a window lasts a minute. */
const RATE_WINDOW_KEEP_MS = 60 * 60_000
const PURGE_EVERY = 200

export class DrizzleRateWindowStore implements RateWindowStore {
  private hits = 0
  constructor(private readonly db: AeraDatabase) {}

  async hit(input: { key: string; windowStart: string; now: string }): Promise<number> {
    // One upsert: concurrent requests on any instance each add exactly one.
    const [row] = await this.db
      .insert(requestRateWindows)
      .values({ key: input.key, windowStart: input.windowStart, count: 1 })
      .onConflictDoUpdate({
        target: [requestRateWindows.key, requestRateWindows.windowStart],
        set: { count: sql`${requestRateWindows.count} + 1` },
      })
      .returning({ count: requestRateWindows.count })
    this.hits += 1
    if (this.hits % PURGE_EVERY === 0)
      await this.db
        .delete(requestRateWindows)
        .where(
          lt(
            requestRateWindows.windowStart,
            new Date(Date.parse(input.now) - RATE_WINDOW_KEEP_MS).toISOString(),
          ),
        )
    return row?.count ?? Number.MAX_SAFE_INTEGER
  }
}

export class MemoryRateWindowStore implements RateWindowStore {
  private readonly windows = new Map<string, number>()
  async hit(input: { key: string; windowStart: string; now: string }): Promise<number> {
    const id = `${input.key}\u0000${input.windowStart}`
    const count = (this.windows.get(id) ?? 0) + 1
    this.windows.set(id, count)
    for (const key of this.windows.keys())
      if (
        key.split('\u0000')[1]! <
        new Date(Date.parse(input.now) - RATE_WINDOW_KEEP_MS).toISOString()
      )
        this.windows.delete(key)
    return count
  }
}

type IdempotencyRow = typeof requestIdempotency.$inferSelect

function claimOf(row: IdempotencyRow): IdempotencyClaim {
  return row.status === 'done'
    ? {
        state: 'done',
        fingerprint: row.fingerprint,
        result: (row.result ?? {}) as Record<string, unknown>,
      }
    : { state: 'pending', fingerprint: row.fingerprint }
}

export class DrizzleIdempotencyStore implements IdempotencyStore {
  private claims = 0
  constructor(private readonly db: AeraDatabase) {}

  async claim(
    input: Parameters<IdempotencyStore['claim']>[0],
    retry = true,
  ): Promise<IdempotencyClaim> {
    this.claims += 1
    if (this.claims % PURGE_EVERY === 0) await this.purgeExpired(input.now)
    // Insert, or take over a row whose time is up; a live row is left as it is.
    const [claimed] = await this.db
      .insert(requestIdempotency)
      .values({
        workspaceId: input.workspaceId,
        key: input.key,
        fingerprint: input.fingerprint,
        status: 'pending',
        result: null,
        createdAt: input.now,
        expiresAt: input.pendingUntil,
      })
      .onConflictDoUpdate({
        target: [requestIdempotency.workspaceId, requestIdempotency.key],
        set: {
          fingerprint: input.fingerprint,
          status: 'pending',
          result: null,
          createdAt: input.now,
          expiresAt: input.pendingUntil,
        },
        setWhere: lte(requestIdempotency.expiresAt, input.now),
      })
      .returning()
    // A row comes back only when this request inserted it or took over an expired one.
    if (claimed) return { state: 'claimed' }
    const [row] = await this.db
      .select()
      .from(requestIdempotency)
      .where(
        and(
          eq(requestIdempotency.workspaceId, input.workspaceId),
          eq(requestIdempotency.key, input.key),
        ),
      )
      .limit(1)
    // Released between the two statements: try once more rather than guess.
    if (!row) return retry ? this.claim(input, false) : { state: 'pending', fingerprint: '' }
    return claimOf(row)
  }

  async complete(input: Parameters<IdempotencyStore['complete']>[0]): Promise<void> {
    await this.db
      .update(requestIdempotency)
      .set({ status: 'done', result: input.result, expiresAt: input.expiresAt })
      .where(
        and(
          eq(requestIdempotency.workspaceId, input.workspaceId),
          eq(requestIdempotency.key, input.key),
        ),
      )
  }

  async release(workspaceId: string, key: string): Promise<void> {
    await this.db
      .delete(requestIdempotency)
      .where(
        and(
          eq(requestIdempotency.workspaceId, workspaceId),
          eq(requestIdempotency.key, key),
          eq(requestIdempotency.status, 'pending'),
        ),
      )
  }

  async purgeExpired(now: string): Promise<number> {
    const rows = await this.db
      .delete(requestIdempotency)
      .where(lte(requestIdempotency.expiresAt, now))
      .returning({ key: requestIdempotency.key })
    return rows.length
  }
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly rows = new Map<string, IdempotencyRow>()
  private id = (workspaceId: string, key: string) => `${workspaceId}\u0000${key}`

  async claim(input: Parameters<IdempotencyStore['claim']>[0]): Promise<IdempotencyClaim> {
    const id = this.id(input.workspaceId, input.key)
    const row = this.rows.get(id)
    if (row && Date.parse(row.expiresAt) > Date.parse(input.now)) return claimOf(row)
    this.rows.set(id, {
      workspaceId: input.workspaceId,
      key: input.key,
      fingerprint: input.fingerprint,
      status: 'pending',
      result: null,
      createdAt: input.now,
      expiresAt: input.pendingUntil,
    })
    return { state: 'claimed' }
  }

  async complete(input: Parameters<IdempotencyStore['complete']>[0]): Promise<void> {
    const row = this.rows.get(this.id(input.workspaceId, input.key))
    if (row)
      this.rows.set(this.id(input.workspaceId, input.key), {
        ...row,
        status: 'done',
        result: input.result,
        expiresAt: input.expiresAt,
      })
  }

  async release(workspaceId: string, key: string): Promise<void> {
    const row = this.rows.get(this.id(workspaceId, key))
    if (row?.status === 'pending') this.rows.delete(this.id(workspaceId, key))
  }

  async purgeExpired(now: string): Promise<number> {
    let removed = 0
    for (const [id, row] of this.rows)
      if (Date.parse(row.expiresAt) <= Date.parse(now)) {
        this.rows.delete(id)
        removed += 1
      }
    return removed
  }
}
