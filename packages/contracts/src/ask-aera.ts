import type { AiRequestUsage, RevenueType, TrustClass } from '@aera/domain'

export type AskAeraLocale = 'ru' | 'en'

export type AskAeraSourceDto = {
  id: string
  displayName: string
  status: string
}

/** Client-bound keys only. Money in `current`/`comparison` always comes from Core, never the LLM. */
export type AskAeraBoundEvidenceDto = {
  metricKey: string
  current: number | null
  comparison: number | null
  unit: string
}

export type AskAeraBoundContextDto = {
  briefId: string | null
  insightId: string | null
  metricKeys: string[]
  evidence: AskAeraBoundEvidenceDto[]
}

export type AskAeraRequestDto = {
  message: string
  locale?: AskAeraLocale
  briefId?: string
  insightId?: string
  metricKeys?: string[]
  /** Bind keys only. Client-supplied amounts are ignored. */
  evidence?: Array<string | { metricKey: string }>
  /**
   * «Спросить про это» (ADR-025 step 9): where the question was asked from. Identifiers only;
   * Core reads the entity itself within the asker's record scope.
   */
  about?: {
    surface: 'widget' | 'record' | 'task'
    ref?: { object: 'deal' | 'contact' | 'company'; id: string }
    metricId?: string
    days?: number
  }
}

export type AskAeraResponseDto = {
  workspaceId: string
  recognized: boolean
  kind:
    | 'help'
    | 'sources'
    | 'changes'
    | 'metric'
    | 'insight'
    | 'brief'
    | 'open'
    | 'confirmation_required'
  answer: string
  periodDays: number | null
  sources: AskAeraSourceDto[]
  /** Current metering state after a consumed business question; null when no quota was spent. */
  aiRequests: AiRequestUsage | null
  context: AskAeraBoundContextDto
  /**
   * «Почему упала выручка?» drilldown. Sent with `kind: 'changes'` so clients that do not know the
   * report yet still show `answer`; clients that do render this structure instead.
   */
  investigation?: RevenueInvestigationDto
  /**
   * Typed answer blocks (ADR-025). Additive: `answer` stays the plain-text fallback for Telegram,
   * MAX, MCP and older clients. Every number in a block comes from Core facts; unknown is null.
   */
  blocks?: AskBlockDto[]
  /** Two to four follow-up questions that fit this answer; never more than four. */
  followUps?: string[]
}

/** Units a block value can have. Money is integer minor units of `currency`. */
export type AskBlockUnit = 'money' | 'count' | 'ratio' | 'days' | 'text'

/**
 * Revenue semantics of a money value; expected and paid never share one block (AGENTS.md 5).
 * `DEAL_VALUE` is a CRM deal amount: a sales figure, never a payment.
 */
export type AskBlockRevenueType = RevenueType | 'DEAL_VALUE'

export type AskBlockPeriodDto = {
  from: string
  to: string
  /** Length in days when the period is a rolling window; null for a calendar range. */
  days: number | null
}

/** «На Главную»: what the cabinet may pin. Mirrors a Home metric widget (metric-catalog-routes). */
export type AskBlockPinDto = {
  kind: 'metric_widget'
  widget: {
    /** Metric-catalog id, e.g. `a.verified_paid_revenue`. */
    metricId: string
    view: 'number' | 'line' | 'bar' | 'table'
    days: '1' | '7' | '30' | '90' | '365'
    /** CRM numbers only: the widget keeps this split (metric-catalog breakdown). */
    by?: 'owner' | 'pipeline' | 'stage' | 'month' | 'lost_reason'
  }
}

export type AskBlockTrust = TrustClass

export type AskMetricBlockDto = {
  type: 'metric'
  metricKey: string
  label: string
  value: number | null
  unit: AskBlockUnit
  currency: string | null
  revenueType?: AskBlockRevenueType
  comparison: number | null
  /** value − comparison; null when either side is unknown. */
  delta: number | null
  trust: AskBlockTrust
  period: AskBlockPeriodDto
  comparisonPeriod: AskBlockPeriodDto | null
  /** Why the value is null, in the answer language. */
  unavailableReason?: string
  pin?: AskBlockPinDto
}

export type AskChartPointDto = { t: string; v: number | null }

export type AskChartSeriesDto = { key: string; label: string; points: AskChartPointDto[] }

export type AskChartBlockDto = {
  type: 'chart'
  chart: 'line' | 'bar'
  metricKey: string
  label: string
  unit: AskBlockUnit
  currency: string | null
  revenueType?: AskBlockRevenueType
  /** One point per local day (`t` = YYYY-MM-DD); null is an unknown day, never zero. */
  series: AskChartSeriesDto[]
  comparisonSeries?: AskChartSeriesDto[]
  period: AskBlockPeriodDto
  pin?: AskBlockPinDto
}

export type AskTableColumnDto = {
  key: string
  label: string
  unit?: AskBlockUnit
  revenueType?: AskBlockRevenueType
}

export type AskTableBlockDto = {
  type: 'table'
  title: string | null
  columns: AskTableColumnDto[]
  rows: Array<Record<string, string | number | null>>
  /** Currency of every money column of the table. */
  currency: string | null
  /** Rows that exist in total (may exceed `rows.length`); null when unknown. */
  total: number | null
  truncated: boolean
  pin?: AskBlockPinDto
}

export type AskComparisonSideDto = {
  label: string
  period: AskBlockPeriodDto
  value: number | null
}

export type AskComparisonBlockDto = {
  type: 'comparison'
  metricKey: string
  label: string
  unit: AskBlockUnit
  currency: string | null
  revenueType?: AskBlockRevenueType
  a: AskComparisonSideDto
  b: AskComparisonSideDto
  /** a − b; null when either side is unknown. */
  delta: number | null
  /** delta / |b|; null when b is unknown or zero. */
  deltaPct: number | null
  trust: AskBlockTrust
  pin?: AskBlockPinDto
}

/** One entity in a `records` block: a deal, client, task, chat, ticket, lead or event. */
export type AskRecordItemDto = {
  id: string
  title: string
  subtitle: string | null
  fields: Array<{ label: string; value: string | number | null; unit?: AskBlockUnit }>
  /** Cabinet path of the entity's own screen (relative, no host); null when it has none. */
  href: string | null
}

export type AskRecordsBlockDto = {
  type: 'records'
  object: 'deal' | 'contact' | 'company' | 'task' | 'chat' | 'ticket' | 'lead' | 'event' | 'invoice'
  title: string | null
  items: AskRecordItemDto[]
  /** Currency of every money field of the block. */
  currency: string | null
  total: number | null
  truncated: boolean
}

/** Internal writes Ask may propose (ADR-025 step 7, risk T1). Nothing here reaches a client. */
export type AskActionTool =
  | 'tasks.create'
  | 'reminders.create'
  | 'deal.move'
  | 'deal.set_amount'
  | 'notes.create'
  | 'calendar.create'
  /** T2 (step 8): reach clients only from a confirmed card, ≤20 recipients, exact text. */
  | 'inbox.reply'
  | 'reminders.send'
  /** A broadcast is only ever saved as a draft; it starts from «Маркетинг», never from Ask. */
  | 'broadcast.draft'

export type AskPendingActionStatus =
  'proposed' | 'confirmed' | 'rejected' | 'expired' | 'failed' | 'unknown' | 'superseded'

/** A proposal the person confirms with a button; a typed «да» never confirms. */
export type AskPendingActionDto = {
  id: string
  tool: AskActionTool
  risk: 'T1' | 'T2'
  status: AskPendingActionStatus
  /** Sent back with confirm: the server refuses a confirmation for different arguments. */
  argsHash: string
  preview: {
    title: string
    changes: Array<{ field: string; before: string | null; after: string }>
    target: { label: string; href: string | null } | null
    consequence: string
    /** T2: every recipient and the exact text that will be sent (hashed into the card). */
    message?: {
      channel: string
      subject: string | null
      text: string
      to: Array<{ label: string; detail: string | null }>
      excluded: number
    }
  }
  /** Fields «Изменить» may change, with their current values. */
  editable: Array<{ key: 'title' | 'dueAt' | 'body' | 'stage'; label: string; value: string }>
  createdAt: string
  expiresAt: string
  result: { href: string | null; sent?: number; failed?: number; notSent?: number } | null
  failure: string | null
}

export type AskActionBlockDto = { type: 'action'; pendingAction: AskPendingActionDto }

export type AskTextBlockDto = { type: 'text'; md: string }

/** Coverage notes set by Core, never by the model, and never omitted by it. */
export type AskCaveatsBlockDto = {
  type: 'caveats'
  sources: AskAeraSourceDto[]
  limitations: string[]
}

export type AskBlockDto =
  | AskTextBlockDto
  | AskMetricBlockDto
  | AskChartBlockDto
  | AskTableBlockDto
  | AskComparisonBlockDto
  | AskRecordsBlockDto
  | AskActionBlockDto
  | AskCaveatsBlockDto

export type RevenueDriverDimension = 'channel' | 'source' | 'owner'

/**
 * One slice of the revenue change. Values are base-currency minor units from Core facts; a
 * driver is a measured contribution, never a proven cause.
 */
export type RevenueDriverDto = {
  dimension: RevenueDriverDimension
  /** Channel key (`unattributed` included), connection id or CRM staff id. */
  key: string
  /** Human label when Core has one (connection name); null otherwise. */
  label: string | null
  currentMinor: number
  comparisonMinor: number
  deltaMinor: number
  /** deltaMinor / total delta; null when the total did not change. */
  shareOfChange: number | null
  rows: number
  comparisonRows: number
  /** Access-checked records endpoint (analytics.read) for exactly this slice and period. */
  drilldownPath: string
}

export type RevenueHypothesisCode =
  | 'VOLUME_DECLINE'
  | 'VOLUME_GROWTH'
  | 'AVERAGE_CHECK_DECLINE'
  | 'AVERAGE_CHECK_GROWTH'
  | 'CHANNEL_DECLINE'
  | 'CHANNEL_GROWTH'
  | 'SOURCE_DECLINE'
  | 'SOURCE_GROWTH'
  | 'OWNER_DECLINE'
  | 'OWNER_GROWTH'

export type RevenueNextActionCode =
  | 'REVIEW_CHANNEL'
  | 'REVIEW_SOURCE_SYNC'
  | 'REVIEW_OWNER'
  | 'REVIEW_AVERAGE_CHECK'
  | 'REVIEW_FUNNEL'
  | 'CONNECT_PAYMENTS'
  | 'CHECK_ATTRIBUTION'

export type RevenueInvestigationLimitation =
  | 'REVENUE_UNAVAILABLE'
  | 'COMPARISON_UNAVAILABLE'
  | 'DEGRADED_REVENUE'
  | 'DECOMPOSITION_UNAVAILABLE'
  | 'UNKNOWN_AMOUNTS'
  | 'LOW_CHANNEL_COVERAGE'
  | 'LOW_OWNER_COVERAGE'
  | 'PIPELINE_DIMENSION_ABSENT'
  | 'GROUPS_TRUNCATED'

export type RevenueInvestigationDto = {
  version: 1
  metricKey: 'verified_paid_revenue'
  /** Always `not_established`: AERA shows where the change sits, not why it happened. */
  causality: 'not_established'
  currency: string
  timeZone: string
  period: { from: string; to: string }
  comparisonPeriod: { from: string; to: string }
  total: {
    currentMinor: number | null
    comparisonMinor: number | null
    deltaMinor: number | null
    trust: string
  }
  direction: 'down' | 'up' | 'flat' | 'unknown'
  /** Revenue = completed deals × average paid check; residual reconciles to the total. */
  decomposition: {
    completed: { current: number | null; comparison: number | null }
    averageCheckMinor: { current: number | null; comparison: number | null }
    volumeEffectMinor: number | null
    checkEffectMinor: number | null
    residualMinor: number | null
  }
  drivers: RevenueDriverDto[]
  /** Share of current revenue with a known slice value; null when there is no revenue. */
  coverage: { channel: number | null; owner: number | null; unknownAmountRows: number }
  hypotheses: Array<{
    code: RevenueHypothesisCode
    claim: 'contribution'
    dimension: RevenueDriverDimension | 'decomposition'
    key: string | null
    deltaMinor: number
  }>
  nextActions: Array<{
    code: RevenueNextActionCode
    dimension: RevenueDriverDimension | null
    key: string | null
  }>
  limitations: RevenueInvestigationLimitation[]
  sources: AskAeraSourceDto[]
}

export type AskAeraHistoryMessageDto = {
  id: string
  role: 'user' | 'assistant'
  text: string
  kind: string | null
  /** The answer's typed blocks when the turn was saved with them (ADR-025 step 6). */
  blocks?: AskBlockDto[]
  createdAt: string
  /** True for turns of the caller's current login session; only these reach the model. */
  currentSession: boolean
}

export type AskAeraHistoryDto = {
  workspaceId: string
  messages: AskAeraHistoryMessageDto[]
}

// ── «AERA заметила» (ADR-025 step 10): deterministic findings on Home ────────────────────────

export type AskNoticedKind =
  | 'revenue_drop'
  | 'revenue_growth'
  | 'stale_deals'
  | 'overdue_invoices'
  | 'unanswered_chats'
  | 'overdue_tasks'

export type AskNoticedItemDto = {
  /** Stable for the same finding on the same day, so a dismissal or a digest can dedupe it. */
  id: string
  kind: AskNoticedKind
  severity: 'high' | 'medium' | 'low'
  title: string
  detail: string
  /** The headline figure; null when unknown (shown as «—»), never 0. */
  value: number | null
  unit: 'money' | 'count' | 'percent'
  currency: string | null
  /** Paid revenue and client debt are never one figure. */
  revenueType?: 'VERIFIED_PAID' | 'RECEIVABLE'
  /** A cabinet path to act on it. */
  href: string
  /** The question «Спросить AERA» opens with. */
  question: string
}

export type AskNoticedDto = {
  workspaceId: string
  /** False while the feed is switched off for this installation: the widget shows nothing. */
  enabled: boolean
  computedAt: string
  items: AskNoticedItemDto[]
}

/** The daily Telegram/MAX digest of the same findings: opt-in, off by default. */
export type AskNoticedDigestDto = {
  enabled: boolean
  /** False when the role cannot get it (whole-workspace data) or no bot is linked. */
  available: boolean
  channels: Array<'telegram' | 'max'>
}

/** «Что видит ИИ»: what Ask may send to the language model, per workspace. */
export type AskModelViewDto = {
  /** Contact and client names (emails and phones are always masked). Default on. */
  names: boolean
  /** Texts of client messages and tickets. Default off. */
  messages: boolean
  /** Amounts of single deals, invoices and payments; totals are always sent. Default on. */
  amounts: boolean
  /** True for owner and admin: only they can change it. */
  canManage: boolean
}
