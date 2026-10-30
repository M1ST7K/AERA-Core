import {
  AI_SPEND_KINDS,
  type AiSpendEvent,
  type AiSpendKind,
  type AiSpendLedger,
  type AiSpendTotals,
} from '@aera/domain'
import { and, eq, gte, lt, sql } from 'drizzle-orm'
import { aiSpendEvents } from './billing-schema'
import type { AeraDatabase } from './store'

/** Volume-only AI spend ledger. A repeated id (a retried job) is recorded once. */
export class DrizzleAiSpendStore implements AiSpendLedger {
  constructor(private readonly db: AeraDatabase) {}

  async record(event: AiSpendEvent): Promise<void> {
    await this.db
      .insert(aiSpendEvents)
      .values({
        id: event.id,
        workspaceId: event.workspaceId,
        kind: event.kind,
        subjectId: event.subjectId,
        promptTokens: event.promptTokens,
        completionTokens: event.completionTokens,
        audioMs: event.audioMs,
        at: new Date(event.at).toISOString(),
      })
      .onConflictDoNothing({ target: aiSpendEvents.id })
  }

  async totals(workspaceId: string, from: Date, to: Date): Promise<AiSpendTotals[]> {
    const rows = await this.db
      .select({
        kind: aiSpendEvents.kind,
        count: sql<number>`count(*)::int`,
        promptTokens: sql<number>`coalesce(sum(${aiSpendEvents.promptTokens}), 0)::int`,
        completionTokens: sql<number>`coalesce(sum(${aiSpendEvents.completionTokens}), 0)::int`,
        audioMs: sql<number>`coalesce(sum(${aiSpendEvents.audioMs}), 0)::bigint`,
        unmeasuredTokens: sql<number>`count(*) filter (where ${aiSpendEvents.promptTokens} is null or ${aiSpendEvents.completionTokens} is null)::int`,
        unmeasuredAudio: sql<number>`count(*) filter (where ${aiSpendEvents.audioMs} is null)::int`,
      })
      .from(aiSpendEvents)
      .where(
        and(
          eq(aiSpendEvents.workspaceId, workspaceId),
          gte(aiSpendEvents.at, from.toISOString()),
          lt(aiSpendEvents.at, to.toISOString()),
        ),
      )
      .groupBy(aiSpendEvents.kind)
    return rows.flatMap((row) => {
      if (!AI_SPEND_KINDS.includes(row.kind as AiSpendKind)) return []
      const kind = row.kind as AiSpendKind
      return [
        {
          kind,
          count: Number(row.count),
          promptTokens: Number(row.promptTokens),
          completionTokens: Number(row.completionTokens),
          audioMs: Number(row.audioMs),
          unmeasured: Number(
            kind === 'call_transcription' ? row.unmeasuredAudio : row.unmeasuredTokens,
          ),
        },
      ]
    })
  }
}
