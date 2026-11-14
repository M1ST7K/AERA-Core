/**
 * NPS and CSAT surveys sent as a personal link. The client answers on a public page; the score
 * lands in customer feedback, a low score can open a follow-up ticket.
 */

export type SurveyKind = 'nps' | 'csat'
export const SURVEY_KINDS: readonly SurveyKind[] = ['nps', 'csat']

export const SURVEY_LIMITS = {
  question: 200,
  comment: 2000,
  recipient: 120,
  /** A link stays answerable for 30 days. */
  ttlDays: 30,
} as const

export type SurveySettings = {
  workspaceId: string
  /** Create a CSAT link automatically when a ticket is solved. */
  csatOnSolve: boolean
  /** Open a follow-up ticket for NPS 0–6 and CSAT 1–2. */
  followUpLowScores: boolean
  npsQuestion: string
  csatQuestion: string
  updatedAt: string
}

export const DEFAULT_SURVEY_QUESTIONS: Record<SurveyKind, string> = {
  nps: 'Насколько вероятно, что вы порекомендуете нас друзьям или коллегам?',
  csat: 'Как вы оцениваете решение вашего обращения?',
}

export type SurveyRequest = {
  id: string
  workspaceId: string
  kind: SurveyKind
  tokenHash: string
  ticketId: string | null
  recipient: string | null
  question: string
  createdBy: string | null
  createdAt: string
  expiresAt: string
  answeredAt: string | null
  score: number | null
  comment: string | null
  feedbackId: string | null
  followUpTicketId: string | null
}

export const SURVEY_SCALE: Record<SurveyKind, { min: number; max: number }> = {
  nps: { min: 0, max: 10 },
  csat: { min: 1, max: 5 },
}

export function surveyScoreValid(kind: SurveyKind, score: unknown): score is number {
  const { min, max } = SURVEY_SCALE[kind]
  return typeof score === 'number' && Number.isInteger(score) && score >= min && score <= max
}

/** NPS detractor (0–6) or unhappy CSAT (1–2). */
export function surveyIsLow(kind: SurveyKind, score: number): boolean {
  return kind === 'nps' ? score <= 6 : score <= 2
}

export type SurveyTrendPoint = { week: string; responses: number; score: number | null }

/**
 * Weekly score trend (ISO week starting Monday, UTC). NPS −100…100, CSAT % of 4–5.
 * Weeks without answers keep a null score, never 0.
 */
export function surveyTrend(
  kind: SurveyKind,
  answers: readonly { score: number; at: string }[],
  now: Date,
  weeks = 12,
): SurveyTrendPoint[] {
  const monday = (at: number) => {
    const date = new Date(at)
    const day = (date.getUTCDay() + 6) % 7
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - day)
  }
  const current = monday(now.getTime())
  const buckets = new Map<number, number[]>()
  for (let index = weeks - 1; index >= 0; index -= 1)
    buckets.set(current - index * 7 * 86_400_000, [])
  for (const answer of answers) {
    const bucket = buckets.get(monday(Date.parse(answer.at)))
    if (bucket) bucket.push(answer.score)
  }
  return [...buckets.entries()].map(([week, scores]) => {
    if (!scores.length)
      return { week: new Date(week).toISOString().slice(0, 10), responses: 0, score: null }
    const score =
      kind === 'nps'
        ? Math.round(
            ((scores.filter((s) => s >= 9).length - scores.filter((s) => s <= 6).length) /
              scores.length) *
              100,
          )
        : Math.round((scores.filter((s) => s >= 4).length / scores.length) * 100)
    return { week: new Date(week).toISOString().slice(0, 10), responses: scores.length, score }
  })
}
