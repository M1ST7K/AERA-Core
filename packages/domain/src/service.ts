import { addBusinessMinutes, type BusinessHours } from './mail-sla'

/**
 * Service desk (Major 8): tickets, SLA goals, knowledge base and NPS/CSAT feedback.
 * Contract: Obsidian «2026-10-22 — Major 8 service and marketing contract».
 */

export const TICKET_STATUSES = ['new', 'open', 'pending', 'on_hold', 'solved', 'closed'] as const
export type TicketStatus = (typeof TICKET_STATUSES)[number]

export const TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const
export type TicketPriority = (typeof TICKET_PRIORITIES)[number]

export const TICKET_CHANNELS = [
  'manual',
  'email',
  'web_form',
  'chat',
  'phone',
  'messenger',
] as const
export type TicketChannel = (typeof TICKET_CHANNELS)[number]

/** Who caused a change; the same set as the CRM audit origin (Major 3) and workflows (Major 5). */
export const CHANGE_ORIGINS = ['user', 'workflow', 'integration', 'system', 'ai'] as const
export type ChangeOrigin = (typeof CHANGE_ORIGINS)[number]

export const TICKET_EVENT_KINDS = [
  'created',
  'comment',
  'response_logged',
  'status_changed',
  'priority_changed',
  'assigned',
  'updated',
] as const
export type TicketEventKind = (typeof TICKET_EVENT_KINDS)[number]

/** Solved and closed tickets have stopped the resolution clock. */
export const RESOLVED_TICKET_STATUSES: readonly TicketStatus[] = ['solved', 'closed']

export type SlaTarget = { firstResponseMinutes: number; resolutionMinutes: number }
export type SlaTargets = Record<TicketPriority, SlaTarget>

/** A sensible starting point; owners change it in the SLA policy. */
export const DEFAULT_SLA_TARGETS: SlaTargets = {
  urgent: { firstResponseMinutes: 60, resolutionMinutes: 8 * 60 },
  high: { firstResponseMinutes: 4 * 60, resolutionMinutes: 24 * 60 },
  normal: { firstResponseMinutes: 8 * 60, resolutionMinutes: 3 * 24 * 60 },
  low: { firstResponseMinutes: 24 * 60, resolutionMinutes: 7 * 24 * 60 },
}
export const SLA_MAX_MINUTES = 90 * 24 * 60

export type SlaPolicy = {
  id: string
  workspaceId: string
  name: string
  isDefault: boolean
  targets: SlaTargets
  /** Working schedule in the workspace time zone; null = the clock runs 24/7. */
  hours: BusinessHours | null
  /** «Ждём клиента» and «Отложено» stop the clock until the ticket moves on. */
  pauseOnPending: boolean
  createdAt: string
  updatedAt: string
  version: number
}

/**
 * running — the clock is ticking; at_risk — less than 20 % of the window is left;
 * breached — the deadline passed and nothing happened; met / missed — done in time / late;
 * paused — the ticket waits on the customer and the policy stops the clock meanwhile.
 */
export const SLA_CLOCK_STATES = [
  'running',
  'at_risk',
  'breached',
  'met',
  'missed',
  'paused',
] as const
export type SlaClockState = (typeof SLA_CLOCK_STATES)[number]

export type SlaClock = { dueAt: string; completedAt: string | null; state: SlaClockState }

const AT_RISK_SHARE = 0.2

/** Statuses that stop the clock when the policy pauses on waiting. */
export const SLA_PAUSE_STATUSES: readonly TicketStatus[] = ['pending', 'on_hold']

/**
 * Deadlines are stored as instants. Business hours and pauses are applied when they are
 * computed, so reading a clock stays a plain comparison.
 */
export function slaClock(
  startedAt: string,
  dueAt: string,
  completedAt: string | null,
  now: Date,
  pausedAt: string | null = null,
): SlaClock {
  const due = Date.parse(dueAt)
  if (completedAt)
    return { dueAt, completedAt, state: Date.parse(completedAt) <= due ? 'met' : 'missed' }
  // A pause that began before the deadline freezes the clock; a late pause cannot undo a breach.
  if (pausedAt && Date.parse(pausedAt) <= due) return { dueAt, completedAt: null, state: 'paused' }
  const at = now.getTime()
  if (at > due) return { dueAt, completedAt: null, state: 'breached' }
  const window = due - Date.parse(startedAt)
  const left = due - at
  return {
    dueAt,
    completedAt: null,
    state: window > 0 && left / window < AT_RISK_SHARE ? 'at_risk' : 'running',
  }
}

export function slaDueAt(
  startedAt: string,
  minutes: number,
  hours: BusinessHours | null = null,
  timeZone = 'UTC',
): string {
  return new Date(addBusinessMinutes(Date.parse(startedAt), minutes, hours, timeZone)).toISOString()
}

/**
 * Both deadlines of a ticket: the target plus every minute the clock was paused, counted on
 * the policy schedule from when the ticket arrived.
 */
export function slaDeadlines(input: {
  createdAt: string
  target: SlaTarget
  hours: BusinessHours | null
  timeZone: string
  pausedMinutes: number
}): { firstResponseDueAt: string; resolutionDueAt: string } {
  const extra = Math.max(0, input.pausedMinutes)
  return {
    firstResponseDueAt: slaDueAt(
      input.createdAt,
      input.target.firstResponseMinutes + extra,
      input.hours,
      input.timeZone,
    ),
    resolutionDueAt: slaDueAt(
      input.createdAt,
      input.target.resolutionMinutes + extra,
      input.hours,
      input.timeZone,
    ),
  }
}

// Knowledge base

export const KB_ARTICLE_STATUSES = ['draft', 'published', 'archived'] as const
export type KbArticleStatus = (typeof KB_ARTICLE_STATUSES)[number]

// Feedback (NPS / CSAT)

export const FEEDBACK_SURVEY_KINDS = ['nps', 'csat'] as const
export type FeedbackSurveyKind = (typeof FEEDBACK_SURVEY_KINDS)[number]

export const FEEDBACK_SCORE_RANGE: Record<FeedbackSurveyKind, { min: number; max: number }> = {
  nps: { min: 0, max: 10 },
  csat: { min: 1, max: 5 },
}

/** Fewer answers than this make the score indicative only; the UI must say so. */
export const FEEDBACK_LOW_SAMPLE = 10

export type FeedbackBreakdown =
  | { kind: 'nps'; promoters: number; passives: number; detractors: number }
  | { kind: 'csat'; satisfied: number; neutral: number; dissatisfied: number }

export type FeedbackScore = {
  responses: number
  /** NPS −100…100 or CSAT 0…100 (% of 4–5); null without answers, never 0. */
  score: number | null
  breakdown: FeedbackBreakdown
  /** Count per score value, from min to max. */
  distribution: { score: number; count: number }[]
  lowSample: boolean
}

export function aggregateFeedbackScore(
  kind: FeedbackSurveyKind,
  scores: readonly number[],
): FeedbackScore {
  const { min, max } = FEEDBACK_SCORE_RANGE[kind]
  const distribution: { score: number; count: number }[] = []
  for (let value = min; value <= max; value += 1)
    distribution.push({ score: value, count: scores.filter((score) => score === value).length })
  const total = scores.length
  const lowSample = total < FEEDBACK_LOW_SAMPLE
  if (kind === 'nps') {
    const promoters = scores.filter((score) => score >= 9).length
    const detractors = scores.filter((score) => score <= 6).length
    const passives = total - promoters - detractors
    return {
      responses: total,
      score: total ? Math.round(((promoters - detractors) / total) * 100) : null,
      breakdown: { kind, promoters, passives, detractors },
      distribution,
      lowSample,
    }
  }
  const satisfied = scores.filter((score) => score >= 4).length
  const dissatisfied = scores.filter((score) => score <= 2).length
  return {
    responses: total,
    score: total ? Math.round((satisfied / total) * 100) : null,
    breakdown: { kind, satisfied, neutral: total - satisfied - dissatisfied, dissatisfied },
    distribution,
    lowSample,
  }
}

/** Median of whole minutes; null for an empty sample. */
export function medianMinutes(values: readonly number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
  return Math.round(median)
}
