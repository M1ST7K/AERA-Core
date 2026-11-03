import { OPERATOR_UNLIMITED, type AiRequestUsage } from './billing'

/**
 * What AI work a workspace paid for with model time. The ledger keeps only volumes (tokens,
 * audio length), never prompts, answers or recordings. Model and provider names are not kept
 * either: the customer sees what the work was, not what ran it.
 */
export const AI_SPEND_KINDS = [
  'ask',
  'call_transcription',
  'call_analysis',
  'ticket_classify',
] as const
export type AiSpendKind = (typeof AI_SPEND_KINDS)[number]

export type AiSpendEvent = {
  id: string
  workspaceId: string
  kind: AiSpendKind
  /** The call analysis job for call work; null for Ask AERA. */
  subjectId: string | null
  /** Null when the provider did not report it: unknown, never zero. */
  promptTokens: number | null
  completionTokens: number | null
  audioMs: number | null
  at: string
}

/** One kind's volume over a period, as the store aggregates it. */
export type AiSpendTotals = {
  kind: AiSpendKind
  count: number
  /** Distinct jobs behind the events: a retried call is one call. */
  subjects: number
  /**
   * The volume this kind is priced by is null when any event lacks it: a partial sum would read
   * as the whole. A volume the kind never uses (tokens for recognition, audio for text) is 0.
   */
  promptTokens: number | null
  completionTokens: number | null
  audioMs: number | null
  /** Events whose provider did not report the volume this kind is priced by. */
  unmeasured: number
}

export interface AiSpendLedger {
  /** Idempotent by event id: the same paid attempt is recorded once. */
  record(event: AiSpendEvent): Promise<void>
  totals(workspaceId: string, from: Date, to: Date): Promise<AiSpendTotals[]>
  /** All recognition and analysis events of the calls first recognised in the window. */
  callCohort(workspaceId: string, from: Date, to: Date): Promise<AiSpendTotals[]>
}

/**
 * The platform's cost of model work, in minor units (kopecks) per unit. Set by the operator from
 * the provider's price list; a missing price makes the cost unknown rather than invented.
 */
export type AiUnitPrices = {
  currency: 'RUB'
  llmInputPer1kTokensMinor: number | null
  llmOutputPer1kTokensMinor: number | null
  sttPerMinuteMinor: number | null
}

export const NO_AI_UNIT_PRICES: AiUnitPrices = {
  currency: 'RUB',
  llmInputPer1kTokensMinor: null,
  llmOutputPer1kTokensMinor: null,
  sttPerMinuteMinor: null,
}

/** Reads one non-negative decimal price; blank is "not set", anything else malformed throws. */
export function parseAiUnitPrice(name: string, value: string | undefined): number | null {
  const raw = value?.trim()
  if (!raw) return null
  if (!/^\d+(\.\d{1,4})?$/.test(raw)) throw new Error(`${name} must be a non-negative number`)
  return Number(raw)
}

/** Cost of one kind's volume in minor units, or null when a needed price or volume is unknown. */
export function aiSpendCostMinor(totals: AiSpendTotals, prices: AiUnitPrices): number | null {
  if (totals.count === 0) return 0
  if (totals.unmeasured > 0) return null
  if (totals.kind === 'call_transcription') {
    if (prices.sttPerMinuteMinor === null || totals.audioMs === null) return null
    return Math.round((totals.audioMs / 60_000) * prices.sttPerMinuteMinor)
  }
  if (
    prices.llmInputPer1kTokensMinor === null ||
    prices.llmOutputPer1kTokensMinor === null ||
    totals.promptTokens === null ||
    totals.completionTokens === null
  )
    return null
  return Math.round(
    (totals.promptTokens / 1000) * prices.llmInputPer1kTokensMinor +
      (totals.completionTokens / 1000) * prices.llmOutputPer1kTokensMinor,
  )
}

export type AiSpendSummary = {
  currency: 'RUB'
  pricesConfigured: boolean
  kinds: Array<AiSpendTotals & { costMinor: number | null }>
  /** Null if any kind's cost is unknown: a partial sum would read as the whole. */
  totalCostMinor: number | null
  /**
   * Calls first recognised in the window, with all their recognition and analysis attempts,
   * whenever those happened: the average is over one cohort of calls.
   */
  callAnalysis: { calls: number; averageCostMinor: number | null }
}

function priced(totals: readonly AiSpendTotals[], prices: AiUnitPrices) {
  const byKind = new Map(totals.map((item) => [item.kind, item]))
  return AI_SPEND_KINDS.map((kind) => {
    const item = byKind.get(kind) ?? {
      kind,
      count: 0,
      subjects: 0,
      promptTokens: 0,
      completionTokens: 0,
      audioMs: 0,
      unmeasured: 0,
    }
    return { ...item, costMinor: aiSpendCostMinor(item, prices) }
  })
}

export function summarizeAiSpend(
  totals: readonly AiSpendTotals[],
  prices: AiUnitPrices,
  callCohort: readonly AiSpendTotals[] = [],
): AiSpendSummary {
  const kinds = priced(totals, prices)
  const costs = kinds.map((item) => item.costMinor)
  const totalCostMinor = costs.every((cost) => cost !== null)
    ? costs.reduce<number>((sum, cost) => sum + cost!, 0)
    : null
  const cohort = priced(callCohort, prices)
  const stt = cohort.find((item) => item.kind === 'call_transcription')!
  const llm = cohort.find((item) => item.kind === 'call_analysis')!
  // A call is one job; a recognition or analysis retried after a paid failure adds cost but not
  // a call.
  const calls = stt.subjects
  const callCost =
    stt.costMinor === null || llm.costMinor === null ? null : stt.costMinor + llm.costMinor
  return {
    currency: prices.currency,
    pricesConfigured:
      prices.llmInputPer1kTokensMinor !== null &&
      prices.llmOutputPer1kTokensMinor !== null &&
      prices.sttPerMinuteMinor !== null,
    kinds,
    totalCostMinor,
    callAnalysis: {
      calls,
      averageCostMinor: calls > 0 && callCost !== null ? Math.round(callCost / calls) : null,
    },
  }
}

export const AI_QUOTA_WARNING_SHARE = 0.8
export type AiQuotaWarning = 'near' | 'reached'

/** Near at 80% of the period's requests, reached when none are left; operators never warn. */
export function aiQuotaWarning(usage: AiRequestUsage): AiQuotaWarning | null {
  if (usage.limit <= 0 || usage.limit >= OPERATOR_UNLIMITED) return null
  if (usage.remaining <= 0) return 'reached'
  if (usage.used >= Math.ceil(usage.limit * AI_QUOTA_WARNING_SHARE)) return 'near'
  return null
}
