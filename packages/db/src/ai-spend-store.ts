import {
  AI_SPEND_KINDS,
  type AiSpendEvent,
  type AiSpendKind,
  type AiSpendLedger,
  type AiSpendTotals,
} from '@aera/domain'
import { and, eq, gte, inArray, lt, sql, type SQL } from 'drizzle-orm'
import { aiSpendEvents } from './billing-schema'
import type { AeraDatabase } from './store'

/** Volume-only AI spend ledger. A repeated event id is recorded once. */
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
    return this.aggregate(
      and(
        eq(aiSpendEvents.workspaceId, workspaceId),
        gte(aiSpendEvents.at, from.toISOString()),
        lt(aiSpendEvents.at, to.toISOString()),
      )!,
    )
  }

  /**
   * Every recognition and analysis event, whenever it happened, of the calls first recognised in
   * the window: one cohort, so a call's cost is never split across windows.
   */
  async callCohort(workspaceId: string, from: Date, to: Date): Promise<AiSpendTotals[]> {
    const firstRecognised = this.db
      .select({ subjectId: aiSpendEvents.subjectId })
      .from(aiSpendEvents)
      .where(
        and(
          eq(aiSpendEvents.workspaceId, workspaceId),
          eq(aiSpendEvents.kind, 'call_transcription'),
        ),
      )
      .groupBy(aiSpendEvents.subjectId)
      .having(
        and(
          gte(sql`min(${aiSpendEvents.at})`, from.toISOString()),
          lt(sql`min(${aiSpendEvents.at})`, to.toISOString()),
        ),
      )
    return this.aggregate(
      and(
        eq(aiSpendEvents.workspaceId, workspaceId),
        inArray(aiSpendEvents.kind, ['call_transcription', 'call_analysis']),
        inArray(aiSpendEvents.subjectId, firstRecognised),
      )!,
    )
  }

  private async aggregate(where: SQL): Promise<AiSpendTotals[]> {
    const rows = await this.db
      .select({
        kind: aiSpendEvents.kind,
        count: sql<number>`count(*)::int`,
        subjects: sql<number>`count(distinct ${aiSpendEvents.subjectId})::int`,
        promptTokens: sql<number>`coalesce(sum(${aiSpendEvents.promptTokens}), 0)::bigint`,
        completionTokens: sql<number>`coalesce(sum(${aiSpendEvents.completionTokens}), 0)::bigint`,
        audioMs: sql<number>`coalesce(sum(${aiSpendEvents.audioMs}), 0)::bigint`,
        unmeasuredTokens: sql<number>`count(*) filter (where ${aiSpendEvents.promptTokens} is null or ${aiSpendEvents.completionTokens} is null)::int`,
        unmeasuredAudio: sql<number>`count(*) filter (where ${aiSpendEvents.audioMs} is null)::int`,
      })
      .from(aiSpendEvents)
      .where(where)
      .groupBy(aiSpendEvents.kind)
    return rows.flatMap((row) => {
      if (!AI_SPEND_KINDS.includes(row.kind as AiSpendKind)) return []
      const kind = row.kind as AiSpendKind
      const audio = kind === 'call_transcription'
      const unmeasured = Number(audio ? row.unmeasuredAudio : row.unmeasuredTokens)
      // The priced volume is unknown, not a partial sum, once any event lacks it.
      const known = (value: number) => (unmeasured > 0 ? null : value)
      return [
        {
          kind,
          count: Number(row.count),
          subjects: Number(row.subjects),
          promptTokens: audio ? 0 : known(Number(row.promptTokens)),
          completionTokens: audio ? 0 : known(Number(row.completionTokens)),
          audioMs: audio ? known(Number(row.audioMs)) : 0,
          unmeasured,
        },
      ]
    })
  }
}
