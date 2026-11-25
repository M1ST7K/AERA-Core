import type { AskAeraHistoryStore, AskAeraMessageRecord, AskAeraMessageRole } from '@aera/domain'
import { and, desc, eq } from 'drizzle-orm'
import { askAeraMessages } from './onboarding-schema'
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
