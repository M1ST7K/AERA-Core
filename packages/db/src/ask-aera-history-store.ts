import type {
  AskAeraHistoryStore,
  AskAeraMessageRecord,
  AskAeraMessageRole,
  AskPendingActionRecord,
  AskPendingActionStore,
} from '@aera/domain'
import { and, desc, eq, gt } from 'drizzle-orm'
import { askAeraMessages, askPendingActions } from './onboarding-schema'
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
