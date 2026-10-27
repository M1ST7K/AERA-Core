/**
 * Regular reports on a saved slice. The subscription row is the only authority for what is sent,
 * when and to whom; a delivery row per (subscription, slot) makes every slot durable and
 * idempotent across restarts and API replicas.
 */

export const REPORT_SLICE_TYPES = ['analytics_view', 'saved_dataset', 'native_saved_view'] as const
export type ReportSliceType = (typeof REPORT_SLICE_TYPES)[number]

export const REPORT_FREQUENCIES = ['daily', 'weekly', 'monthly'] as const
export type ReportFrequency = (typeof REPORT_FREQUENCIES)[number]

/**
 * Channels with a verified, linked destination of a workspace member. Other channels arrive
 * with the delivery abstraction; until then they are not accepted.
 */
export const REPORT_DELIVERY_CHANNELS = ['telegram'] as const
export type ReportDeliveryChannel = (typeof REPORT_DELIVERY_CHANNELS)[number]

export const REPORT_SUBSCRIPTION_STATUSES = ['active', 'invalid'] as const
export type ReportSubscriptionStatus = (typeof REPORT_SUBSCRIPTION_STATUSES)[number]

export const REPORT_INVALID_REASONS = [
  'SLICE_DELETED',
  'SLICE_FORBIDDEN',
  'SLICE_UNSUPPORTED',
] as const
export type ReportInvalidReason = (typeof REPORT_INVALID_REASONS)[number]

export const REPORT_DELIVERY_STATUSES = [
  'pending',
  'claimed',
  'sending',
  'sent',
  'failed',
  'skipped',
] as const
export type ReportDeliveryStatus = (typeof REPORT_DELIVERY_STATUSES)[number]

export const REPORT_DELIVERY_ERRORS = [
  'SLICE_DELETED',
  'SLICE_FORBIDDEN',
  'SLICE_UNSUPPORTED',
  'SUBSCRIPTION_DISABLED',
  'WORKSPACE_INACTIVE',
  'WORKSPACE_FROZEN',
  'OWNER_INACTIVE',
  'RECIPIENT_INACTIVE',
  'RECIPIENT_NOT_LINKED',
  'DAILY_LIMIT_REACHED',
  'RENDER_FAILED',
  'PROVIDER_REJECTED',
  'PROVIDER_UNAVAILABLE',
  'RETRY_EXHAUSTED',
  'DELIVERY_OUTCOME_UNKNOWN',
] as const
export type ReportDeliveryError = (typeof REPORT_DELIVERY_ERRORS)[number]

export const REPORT_LIMITS = {
  subscriptionsPerWorkspace: 20,
  subscriptionsPerOwner: 10,
  deliveriesPerWorkspacePerDay: 50,
  /** Deliveries rendered (each one a full workspace analysis) per scheduler sweep. */
  deliveriesPerSweep: 10,
  maxAttempts: 5,
  /** Telegram accepts 4096 characters; the rest is cut with a marker. */
  payloadChars: 3500,
  nameChars: 80,
  /** Records counted for a CRM view; beyond it the count is unknown, not truncated. */
  nativeCountLimit: 2000,
} as const

export type ReportSchedule = {
  frequency: ReportFrequency
  /** `HH:MM`, 24 h, in `timezone`. */
  localTime: string
  timezone: string
  /** ISO weekday 1 (Mon) … 7 (Sun); weekly only. */
  weekday: number | null
  /** 1 … 31; monthly only. A shorter month uses its last day. */
  dayOfMonth: number | null
}

export type ReportSubscription = ReportSchedule & {
  id: string
  workspaceId: string
  ownerUserId: string
  name: string
  sliceType: ReportSliceType
  sliceId: string
  deliveryChannel: ReportDeliveryChannel
  /** A workspace member; the channel resolves to that member's own verified destination. */
  recipientUserId: string
  enabled: boolean
  status: ReportSubscriptionStatus
  invalidReason: ReportInvalidReason | null
  nextRunAt: string | null
  lastScheduledSlot: string | null
  lastSuccessfulDeliveryAt: string | null
  lastFailureAt: string | null
  lastError: ReportDeliveryError | null
  createdAt: string
  updatedAt: string
}

export type ReportDelivery = {
  id: string
  workspaceId: string
  subscriptionId: string
  /** The scheduled UTC instant; unique per subscription. */
  slot: string
  status: ReportDeliveryStatus
  attempts: number
  nextAttemptAt: string
  leaseOwner: string | null
  leaseExpiresAt: string | null
  providerMessageId: string | null
  errorCode: ReportDeliveryError | null
  createdAt: string
  updatedAt: string
  sentAt: string | null
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/

export function isTimeZone(value: string): boolean {
  if (!value || value.length > 64) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return true
  } catch {
    return false
  }
}

type LocalParts = { year: number; month: number; day: number; hour: number; minute: number }

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    formatters.set(timeZone, f)
  }
  return f
}

export function zonedLocalParts(at: number, timeZone: string): LocalParts & { second: number } {
  const parts = formatter(timeZone).formatToParts(new Date(at))
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? NaN)
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  }
}

/** Offset of `timeZone` from UTC at instant `at`, in ms. */
function offsetAt(at: number, timeZone: string): number {
  const p = zonedLocalParts(at, timeZone)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return asUtc - Math.floor(at / 1000) * 1000
}

/**
 * The UTC instant of a local wall-clock time. A time that occurs twice (autumn) resolves to the
 * first occurrence; a time skipped by a spring-forward gap resolves to the same wall-clock
 * distance after the gap (02:30 → 03:30), so every local day yields exactly one instant.
 */
export function zonedTimeToUtc(local: LocalParts, timeZone: string): number {
  const naive = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute)
  const before = offsetAt(naive - 86_400_000, timeZone)
  const after = offsetAt(naive + 86_400_000, timeZone)
  const valid = [...new Set([before, after])]
    .map((offset) => naive - offset)
    .filter((candidate) => naive - offsetAt(candidate, timeZone) === candidate)
    .sort((a, b) => a - b)
  return valid[0] ?? naive - before
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function isoWeekday(year: number, month: number, day: number): number {
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  return weekday === 0 ? 7 : weekday
}

function scheduledOn(schedule: ReportSchedule, year: number, month: number, day: number): boolean {
  if (schedule.frequency === 'daily') return true
  if (schedule.frequency === 'weekly') return isoWeekday(year, month, day) === schedule.weekday
  const target = Math.min(schedule.dayOfMonth ?? 1, daysInMonth(year, month))
  return day === target
}

/** The first slot strictly after `after`. */
export function nextReportSlot(schedule: ReportSchedule, after: Date): Date {
  const [hour, minute] = schedule.localTime.split(':').map(Number) as [number, number]
  const start = zonedLocalParts(after.getTime(), schedule.timezone)
  const cursor = new Date(Date.UTC(start.year, start.month - 1, start.day))
  // A monthly schedule is due at least once every 31 days; two months bound every case.
  for (let i = 0; i < 64; i += 1) {
    const year = cursor.getUTCFullYear()
    const month = cursor.getUTCMonth() + 1
    const day = cursor.getUTCDate()
    if (scheduledOn(schedule, year, month, day)) {
      const slot = zonedTimeToUtc({ year, month, day, hour, minute }, schedule.timezone)
      if (slot > after.getTime()) return new Date(slot)
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  throw new Error('REPORT_SCHEDULE_UNREACHABLE')
}

/** The closest scheduled slot strictly before `before`. */
export function previousReportSlot(schedule: ReportSchedule, before: Date): Date {
  const [hour, minute] = schedule.localTime.split(':').map(Number) as [number, number]
  const start = zonedLocalParts(before.getTime(), schedule.timezone)
  const cursor = new Date(Date.UTC(start.year, start.month - 1, start.day))
  for (let i = 0; i < 64; i += 1) {
    const year = cursor.getUTCFullYear()
    const month = cursor.getUTCMonth() + 1
    const day = cursor.getUTCDate()
    if (scheduledOn(schedule, year, month, day)) {
      const slot = zonedTimeToUtc({ year, month, day, hour, minute }, schedule.timezone)
      if (slot < before.getTime()) return new Date(slot)
    }
    cursor.setUTCDate(cursor.getUTCDate() - 1)
  }
  throw new Error('REPORT_SCHEDULE_UNREACHABLE')
}

/** Shift a report boundary by local calendar days while preserving its local wall-clock time. */
export function shiftReportLocalDays(at: Date, timeZone: string, days: number): Date {
  const local = zonedLocalParts(at.getTime(), timeZone)
  const cursor = new Date(Date.UTC(local.year, local.month - 1, local.day + days))
  return new Date(
    zonedTimeToUtc(
      {
        year: cursor.getUTCFullYear(),
        month: cursor.getUTCMonth() + 1,
        day: cursor.getUTCDate(),
        hour: local.hour,
        minute: local.minute,
      },
      timeZone,
    ),
  )
}

function localDayOrdinal(at: Date, timeZone: string): number {
  const local = zonedLocalParts(at.getTime(), timeZone)
  return Math.floor(Date.UTC(local.year, local.month - 1, local.day) / 86_400_000)
}

export type ReportAnalysisWindow = {
  period: { from: string; to: string }
  comparison: { from: string; to: string }
}

/**
 * Calendar-correct analytics windows for a scheduled report. With an explicit saved-slice period,
 * N means N local calendar days. Without one, the report covers the interval between adjacent
 * scheduled slots, so a monthly report is a real scheduled month and DST days may be 23/25 hours.
 * The workspace history entitlement caps either form without reverting to fixed 24-hour math.
 */
export function reportAnalysisWindow(
  schedule: ReportSchedule,
  slot: Date,
  explicitPeriodDays: number | null,
  historyDays: number,
): ReportAnalysisWindow {
  const allowedDays = Math.max(1, Math.floor(historyDays))
  const fixedLocalDays = (days: number): ReportAnalysisWindow => {
    const count = Math.max(1, Math.min(Math.floor(days), allowedDays))
    const from = shiftReportLocalDays(slot, schedule.timezone, -count)
    const comparisonFrom = shiftReportLocalDays(from, schedule.timezone, -count)
    return {
      period: { from: from.toISOString(), to: slot.toISOString() },
      comparison: { from: comparisonFrom.toISOString(), to: from.toISOString() },
    }
  }

  if (explicitPeriodDays !== null) return fixedLocalDays(explicitPeriodDays)

  const from = previousReportSlot(schedule, slot)
  const scheduledDays = localDayOrdinal(slot, schedule.timezone) - localDayOrdinal(from, schedule.timezone)
  if (scheduledDays > allowedDays) return fixedLocalDays(allowedDays)
  const comparisonFrom = previousReportSlot(schedule, from)
  return {
    period: { from: from.toISOString(), to: slot.toISOString() },
    comparison: { from: comparisonFrom.toISOString(), to: from.toISOString() },
  }
}

/** The latest slot at or before `now`, starting from a due `from` slot; older slots are skipped. */
export function latestDueSlot(schedule: ReportSchedule, from: Date, now: Date): Date {
  let slot = from
  for (let i = 0; i < 400; i += 1) {
    const next = nextReportSlot(schedule, slot)
    if (next.getTime() > now.getTime()) return slot
    slot = next
  }
  return slot
}

export type ReportSubscriptionInput = {
  name: string
  sliceType: ReportSliceType
  sliceId: string
  frequency: ReportFrequency
  localTime: string
  timezone: string
  weekday: number | null
  dayOfMonth: number | null
  deliveryChannel: ReportDeliveryChannel
  recipientUserId: string
  enabled: boolean
}

const ID = /^[A-Za-z0-9_.:-]{1,120}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validates a create (`partial = false`) or update body. Field codes are returned instead of
 * thrown so the API maps them onto its own validation error.
 */
export function parseReportSubscriptionInput(
  value: unknown,
  base: ReportSubscriptionInput | null,
): { input: ReportSubscriptionInput } | { fields: Record<string, string> } {
  const fields: Record<string, string> = {}
  if (!isRecord(value)) return { fields: { body: 'INVALID' } }
  const allowed = new Set([
    'name',
    'sliceType',
    'sliceId',
    'frequency',
    'localTime',
    'timezone',
    'weekday',
    'dayOfMonth',
    'deliveryChannel',
    'recipientUserId',
    'enabled',
  ])
  for (const key of Object.keys(value)) if (!allowed.has(key)) fields[key] = 'UNSUPPORTED'
  const pick = <K extends keyof ReportSubscriptionInput>(key: K): unknown =>
    key in value ? value[key] : base?.[key]

  const name = pick('name')
  if (
    typeof name !== 'string' ||
    name.trim().length === 0 ||
    name.length > REPORT_LIMITS.nameChars ||
    [...name].some((char) => char.charCodeAt(0) < 0x20)
  )
    fields['name'] = 'INVALID'
  const sliceType = pick('sliceType')
  if (
    typeof sliceType !== 'string' ||
    !(REPORT_SLICE_TYPES as readonly string[]).includes(sliceType)
  )
    fields['sliceType'] = 'INVALID'
  const sliceId = pick('sliceId')
  if (typeof sliceId !== 'string' || !ID.test(sliceId)) fields['sliceId'] = 'INVALID'
  const frequency = pick('frequency')
  if (
    typeof frequency !== 'string' ||
    !(REPORT_FREQUENCIES as readonly string[]).includes(frequency)
  )
    fields['frequency'] = 'INVALID'
  const localTime = pick('localTime')
  if (typeof localTime !== 'string' || !HHMM.test(localTime)) fields['localTime'] = 'INVALID'
  const timezone = pick('timezone')
  if (typeof timezone !== 'string' || !isTimeZone(timezone)) fields['timezone'] = 'INVALID'
  const rawWeekday = pick('weekday') ?? null
  const rawDay = pick('dayOfMonth') ?? null
  const weekday = frequency === 'weekly' ? rawWeekday : null
  const dayOfMonth = frequency === 'monthly' ? rawDay : null
  if (
    frequency === 'weekly' &&
    !(Number.isInteger(weekday) && (weekday as number) >= 1 && (weekday as number) <= 7)
  )
    fields['weekday'] = 'INVALID'
  if (
    frequency === 'monthly' &&
    !(Number.isInteger(dayOfMonth) && (dayOfMonth as number) >= 1 && (dayOfMonth as number) <= 31)
  )
    fields['dayOfMonth'] = 'INVALID'
  const deliveryChannel = pick('deliveryChannel')
  if (
    typeof deliveryChannel !== 'string' ||
    !(REPORT_DELIVERY_CHANNELS as readonly string[]).includes(deliveryChannel)
  )
    fields['deliveryChannel'] = 'UNSUPPORTED'
  const recipientUserId = pick('recipientUserId')
  if (typeof recipientUserId !== 'string' || !ID.test(recipientUserId))
    fields['recipientUserId'] = 'INVALID'
  const enabled = pick('enabled') ?? true
  if (typeof enabled !== 'boolean') fields['enabled'] = 'INVALID'

  if (Object.keys(fields).length > 0) return { fields }
  return {
    input: {
      name: (name as string).trim(),
      sliceType: sliceType as ReportSliceType,
      sliceId: sliceId as string,
      frequency: frequency as ReportFrequency,
      localTime: localTime as string,
      timezone: timezone as string,
      weekday: weekday as number | null,
      dayOfMonth: dayOfMonth as number | null,
      deliveryChannel: deliveryChannel as ReportDeliveryChannel,
      recipientUserId: recipientUserId as string,
      enabled: enabled as boolean,
    },
  }
}

/** Backoff before attempt `attempts + 1`: 1, 5, 15, 60 minutes. */
export function reportRetryDelayMs(attempts: number): number {
  const minutes = [1, 5, 15, 60][Math.min(Math.max(attempts, 1), 4) - 1]!
  return minutes * 60_000
}
