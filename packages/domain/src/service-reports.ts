/**
 * Service reports: SLA attainment, response and resolution times, volume and per-agent load.
 * Pure: the API passes stored tickets of one window and the clock. Unknown stays null, never 0.
 */
import { TICKET_PRIORITIES, type TicketPriority, type TicketStatus } from './service'

export type SlaReportTicket = {
  priority: TicketPriority
  status: TicketStatus
  assigneeUserId: string | null
  createdAt: string
  firstResponseDueAt: string | null
  resolutionDueAt: string | null
  firstRespondedAt: string | null
  solvedAt: string | null
  closedAt: string | null
  slaPausedAt: string | null
}

export type SlaGoalStats = {
  /** Done before the deadline. */
  met: number
  /** Done after the deadline. */
  missed: number
  /** Not done and already past the deadline. */
  breached: number
  /** Not done, still in time or paused. */
  running: number
  /** met ÷ (met + missed + breached), whole percent; null while nothing is decided. */
  attainment: number | null
}

export type SlaReport = {
  window: { from: string; to: string; days: number }
  created: number
  solved: number
  open: number
  /** Tickets that had a deadline; the rest arrived while no SLA policy was set. */
  withSla: number
  firstResponse: SlaGoalStats
  resolution: SlaGoalStats
  medianFirstResponseMinutes: number | null
  medianResolutionMinutes: number | null
  byPriority: {
    priority: TicketPriority
    created: number
    firstResponse: SlaGoalStats
    resolution: SlaGoalStats
  }[]
  byAssignee: {
    assigneeUserId: string | null
    created: number
    solved: number
    open: number
    firstResponse: SlaGoalStats
    resolution: SlaGoalStats
    medianFirstResponseMinutes: number | null
  }[]
  /** One point per local day of the window, oldest first. */
  daily: { date: string; created: number; solved: number }[]
}

const RESOLVED: readonly TicketStatus[] = ['solved', 'closed']

function goal(): SlaGoalStats {
  return { met: 0, missed: 0, breached: 0, running: 0, attainment: null }
}

function count(
  stats: SlaGoalStats,
  dueAt: string | null,
  doneAt: string | null,
  pausedAt: string | null,
  now: number,
) {
  if (!dueAt) return
  const due = Date.parse(dueAt)
  if (doneAt) {
    if (Date.parse(doneAt) <= due) stats.met += 1
    else stats.missed += 1
    return
  }
  if (pausedAt && Date.parse(pausedAt) <= due) stats.running += 1
  else if (now > due) stats.breached += 1
  else stats.running += 1
}

function finish(stats: SlaGoalStats): SlaGoalStats {
  const decided = stats.met + stats.missed + stats.breached
  return { ...stats, attainment: decided ? Math.round((stats.met / decided) * 100) : null }
}

function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return Math.round(
    sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2,
  )
}

function dayKey(at: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at)
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')}`
}

export function serviceSlaReport(input: {
  tickets: readonly SlaReportTicket[]
  now: Date
  days: number
  timeZone: string
  /** Minutes between two instants on the policy schedule; calendar minutes when absent. */
  minutesBetween?: (from: number, to: number) => number
}): SlaReport {
  const now = input.now.getTime()
  const from = now - input.days * 86_400_000
  const between = input.minutesBetween ?? ((a: number, b: number) => Math.round((b - a) / 60_000))
  const tickets = input.tickets.filter((ticket) => {
    const at = Date.parse(ticket.createdAt)
    return at >= from && at <= now
  })
  const first = goal()
  const resolution = goal()
  const firstMinutes: number[] = []
  const resolutionMinutes: number[] = []
  const priorities = new Map<
    TicketPriority,
    { created: number; first: SlaGoalStats; resolution: SlaGoalStats }
  >()
  const people = new Map<
    string,
    {
      id: string | null
      created: number
      solved: number
      open: number
      first: SlaGoalStats
      resolution: SlaGoalStats
      minutes: number[]
    }
  >()
  const days = new Map<string, { created: number; solved: number }>()
  for (let day = 0; day < input.days; day += 1)
    days.set(dayKey(now - (input.days - 1 - day) * 86_400_000, input.timeZone), {
      created: 0,
      solved: 0,
    })

  let solved = 0
  let open = 0
  let withSla = 0
  for (const ticket of tickets) {
    const created = Date.parse(ticket.createdAt)
    const done = ticket.solvedAt ?? ticket.closedAt
    const resolved = RESOLVED.includes(ticket.status)
    if (resolved) solved += 1
    else open += 1
    if (ticket.firstResponseDueAt) withSla += 1
    const priority = priorities.get(ticket.priority) ?? {
      created: 0,
      first: goal(),
      resolution: goal(),
    }
    priorities.set(ticket.priority, priority)
    priority.created += 1
    const key = ticket.assigneeUserId ?? ''
    const person = people.get(key) ?? {
      id: ticket.assigneeUserId,
      created: 0,
      solved: 0,
      open: 0,
      first: goal(),
      resolution: goal(),
      minutes: [],
    }
    people.set(key, person)
    person.created += 1
    if (resolved) person.solved += 1
    else person.open += 1
    for (const stats of [first, priority.first, person.first])
      count(stats, ticket.firstResponseDueAt, ticket.firstRespondedAt, ticket.slaPausedAt, now)
    for (const stats of [resolution, priority.resolution, person.resolution])
      count(stats, ticket.resolutionDueAt, done, ticket.slaPausedAt, now)
    if (ticket.firstRespondedAt) {
      const minutes = between(created, Date.parse(ticket.firstRespondedAt))
      firstMinutes.push(minutes)
      person.minutes.push(minutes)
    }
    if (done) resolutionMinutes.push(between(created, Date.parse(done)))
    const createdDay = days.get(dayKey(created, input.timeZone))
    if (createdDay) createdDay.created += 1
    if (done) {
      const solvedDay = days.get(dayKey(Date.parse(done), input.timeZone))
      if (solvedDay) solvedDay.solved += 1
    }
  }

  return {
    window: {
      from: new Date(from).toISOString(),
      to: new Date(now).toISOString(),
      days: input.days,
    },
    created: tickets.length,
    solved,
    open,
    withSla,
    firstResponse: finish(first),
    resolution: finish(resolution),
    medianFirstResponseMinutes: median(firstMinutes),
    medianResolutionMinutes: median(resolutionMinutes),
    byPriority: TICKET_PRIORITIES.filter((priority) => priorities.has(priority)).map((priority) => {
      const row = priorities.get(priority)!
      return {
        priority,
        created: row.created,
        firstResponse: finish(row.first),
        resolution: finish(row.resolution),
      }
    }),
    byAssignee: [...people.values()]
      .sort((a, b) => b.created - a.created)
      .map((row) => ({
        assigneeUserId: row.id,
        created: row.created,
        solved: row.solved,
        open: row.open,
        firstResponse: finish(row.first),
        resolution: finish(row.resolution),
        medianFirstResponseMinutes: median(row.minutes),
      })),
    daily: [...days.entries()].map(([date, value]) => ({ date, ...value })),
  }
}
