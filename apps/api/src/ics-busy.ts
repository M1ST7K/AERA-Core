/**
 * Busy time from an iCalendar (RFC 5545) feed: Google «secret address in iCal format», Outlook
 * «published calendar» ICS link, iCloud public calendar. Only start and end survive: titles,
 * guests and descriptions are read past and never stored.
 */

export type BusyInterval = { startsAt: string; endsAt: string }

type Prop = { value: string; params: Record<string, string> }
type RawEvent = Record<string, Prop[]>

const MAX_EVENTS = 20_000
const MAX_INSTANCES = 5_000
const MAX_SPAN_MS = 14 * 86_400_000

/** Windows zone names Outlook writes into TZID, mapped to IANA. */
const WINDOWS_ZONES: Record<string, string> = {
  'Russian Standard Time': 'Europe/Moscow',
  'Kaliningrad Standard Time': 'Europe/Kaliningrad',
  'Russia Time Zone 3': 'Europe/Samara',
  'Ekaterinburg Standard Time': 'Asia/Yekaterinburg',
  'N. Central Asia Standard Time': 'Asia/Novosibirsk',
  'North Asia Standard Time': 'Asia/Krasnoyarsk',
  'North Asia East Standard Time': 'Asia/Irkutsk',
  'Yakutsk Standard Time': 'Asia/Yakutsk',
  'Vladivostok Standard Time': 'Asia/Vladivostok',
  'Magadan Standard Time': 'Asia/Magadan',
  'Omsk Standard Time': 'Asia/Omsk',
  UTC: 'UTC',
  'GMT Standard Time': 'Europe/London',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Central European Standard Time': 'Europe/Warsaw',
  'Romance Standard Time': 'Europe/Paris',
  'E. Europe Standard Time': 'Europe/Chisinau',
  'FLE Standard Time': 'Europe/Kiev',
  'Belarus Standard Time': 'Europe/Minsk',
  'Turkey Standard Time': 'Europe/Istanbul',
  'Arabian Standard Time': 'Asia/Dubai',
  'Central Asia Standard Time': 'Asia/Almaty',
  'West Asia Standard Time': 'Asia/Tashkent',
  'Caucasus Standard Time': 'Asia/Yerevan',
  'Georgian Standard Time': 'Asia/Tbilisi',
  'Azerbaijan Standard Time': 'Asia/Baku',
  'China Standard Time': 'Asia/Shanghai',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'India Standard Time': 'Asia/Kolkata',
  'Eastern Standard Time': 'America/New_York',
  'Central Standard Time': 'America/Chicago',
  'Mountain Standard Time': 'America/Denver',
  'Pacific Standard Time': 'America/Los_Angeles',
}

const validZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

function zoneOf(tzid: string | undefined, fallback: string): string {
  if (!tzid) return fallback
  const clean = tzid.replace(/^"|"$/g, '').trim()
  if (WINDOWS_ZONES[clean]) return WINDOWS_ZONES[clean]!
  if (validZone(clean)) return clean
  // «/mozilla.org/20050126_1/Europe/Moscow» and similar prefixed ids.
  const tail = /([A-Z][A-Za-z]+\/[A-Za-z_+-]+(?:\/[A-Za-z_+-]+)?)$/.exec(clean)?.[1]
  return tail && validZone(tail) ? tail : fallback
}

/** Wall clock in a zone → UTC ms (exact across DST). */
function zonedMs(y: number, mo: number, d: number, h: number, mi: number, s: number, zone: string) {
  const wall = Date.UTC(y, mo - 1, d, h, mi, s)
  if (zone === 'UTC') return wall
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  let guess = wall
  for (let i = 0; i < 3; i += 1) {
    const parts = Object.fromEntries(
      format.formatToParts(new Date(guess)).map((p) => [p.type, p.value]),
    )
    const seen = Date.UTC(
      Number(parts['year']),
      Number(parts['month']) - 1,
      Number(parts['day']),
      Number(parts['hour']),
      Number(parts['minute']),
      Number(parts['second']),
    )
    guess += wall - seen
  }
  return guess
}

type Stamp = { ms: number; allDay: boolean }

function parseStamp(prop: Prop | undefined, fallbackZone: string): Stamp | null {
  if (!prop) return null
  const value = prop.value.trim()
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(value)
  if (date || prop.params['VALUE'] === 'DATE') {
    const m = date ?? /^(\d{4})(\d{2})(\d{2})/.exec(value)
    if (!m) return null
    // An all-day event is busy for that whole day in the manager's own zone.
    return { ms: zonedMs(+m[1]!, +m[2]!, +m[3]!, 0, 0, 0, fallbackZone), allDay: true }
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(value)
  if (!m) return null
  const zone = m[7] ? 'UTC' : zoneOf(prop.params['TZID'], fallbackZone)
  return { ms: zonedMs(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, +m[6]!, zone), allDay: false }
}

function parseDuration(value: string | undefined): number | null {
  if (!value) return null
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
    value.trim(),
  )
  if (!m) return null
  const ms =
    ((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 86_400 +
      +(m[4] ?? 0) * 3600 +
      +(m[5] ?? 0) * 60 +
      +(m[6] ?? 0)) *
    1000
  return m[1] === '-' ? null : ms
}

/** Unfolds lines and splits the calendar into VEVENT property maps. */
function readEvents(text: string): RawEvent[] {
  const lines = text
    .replace(/\r\n[ \t]/g, '')
    .replace(/\n[ \t]/g, '')
    .split(/\r?\n/)
  const events: RawEvent[] = []
  let current: RawEvent | null = null
  let nested = 0
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') {
      current = {}
      nested = 0
      continue
    }
    if (line === 'END:VEVENT') {
      if (current) events.push(current)
      current = null
      if (events.length >= MAX_EVENTS) break
      continue
    }
    if (!current) continue
    if (line.startsWith('BEGIN:')) nested += 1
    else if (line.startsWith('END:')) nested -= 1
    if (nested > 0) continue // VALARM and friends
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const [name, ...rawParams] = line.slice(0, colon).split(';')
    const params: Record<string, string> = {}
    for (const param of rawParams) {
      const eq = param.indexOf('=')
      if (eq > 0) params[param.slice(0, eq).toUpperCase()] = param.slice(eq + 1)
    }
    const key = name!.toUpperCase()
    ;(current[key] ??= []).push({ value: line.slice(colon + 1), params })
  }
  return events
}

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

/** Start times of a recurring event inside [from, to): DAILY, WEEKLY (BYDAY), MONTHLY, YEARLY. */
function expand(start: Stamp, rule: string, from: number, to: number, zone: string): number[] {
  const parts = Object.fromEntries(
    rule.split(';').map((item) => {
      const [k, v] = item.split('=')
      return [k!.toUpperCase(), v ?? '']
    }),
  )
  const freq = parts['FREQ']
  const interval = Math.max(1, Math.min(1000, Number(parts['INTERVAL'] ?? 1) || 1))
  const count = parts['COUNT'] ? Math.min(Number(parts['COUNT']) || 0, 100_000) : Infinity
  const until = parts['UNTIL']
    ? (parseStamp({ value: parts['UNTIL'], params: {} }, zone)?.ms ?? null)
    : null
  const byDay = (parts['BYDAY'] ?? '')
    .split(',')
    .map((item) => WEEKDAYS.indexOf(item.replace(/^[+-]?\d+/, '')))
    .filter((index) => index >= 0)
  // Recurrence follows wall-clock time in the event's zone, so DST does not shift a weekly meeting.
  const base = new Date(start.ms)
  const wallParts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(base)
      .map((p) => [p.type, p.value]),
  )
  const y = Number(wallParts['year'])
  const mo = Number(wallParts['month'])
  const d = Number(wallParts['day'])
  const h = Number(wallParts['hour'])
  const mi = Number(wallParts['minute'])
  const s = Number(wallParts['second'])
  const at = (dayOffset: number, monthOffset = 0) => {
    const day = new Date(Date.UTC(y, mo - 1 + monthOffset, d + dayOffset))
    if (monthOffset && day.getUTCDate() !== d) return null // 31st in a short month is skipped
    return zonedMs(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), h, mi, s, zone)
  }
  const out: number[] = []
  let seen = 0
  const accept = (ms: number | null) => {
    if (ms === null || ms < start.ms) return true
    if (until !== null && ms > until) return false
    seen += 1
    if (seen > count) return false
    if (ms >= to) return false
    if (ms >= from) out.push(ms)
    return out.length < MAX_INSTANCES
  }
  const limit = 20_000
  if (freq === 'DAILY') {
    for (let i = 0; i < limit; i += interval) if (!accept(at(i))) break
  } else if (freq === 'WEEKLY') {
    const startWeekday = new Date(Date.UTC(y, mo - 1, d)).getUTCDay()
    const days = byDay.length ? [...byDay].sort((a, b) => a - b) : [startWeekday]
    outer: for (let week = 0; week < limit; week += interval) {
      for (const weekday of days) {
        const offset = week * 7 + (weekday - startWeekday)
        if (offset < 0) continue
        if (!accept(at(offset))) break outer
      }
    }
  } else if (freq === 'MONTHLY') {
    for (let i = 0; i < 2400; i += interval) if (!accept(at(0, i))) break
  } else if (freq === 'YEARLY') {
    for (let i = 0; i < 200; i += interval) if (!accept(at(0, i * 12))) break
  } else {
    if (start.ms >= from && start.ms < to) out.push(start.ms)
  }
  return out
}

export function parseIcsBusy(
  text: string,
  window: { from: Date; to: Date; timeZone: string },
): BusyInterval[] {
  const from = window.from.getTime()
  const to = window.to.getTime()
  const zone = validZone(window.timeZone) ? window.timeZone : 'UTC'
  const events = readEvents(text)
  // A RECURRENCE-ID event replaces one instance of its series.
  const overrides = new Map<string, Set<number>>()
  for (const event of events) {
    const uid = event['UID']?.[0]?.value
    const rid = parseStamp(event['RECURRENCE-ID']?.[0], zone)
    if (uid && rid) (overrides.get(uid) ?? overrides.set(uid, new Set()).get(uid)!).add(rid.ms)
  }
  const busy: BusyInterval[] = []
  for (const event of events) {
    if ((event['STATUS']?.[0]?.value ?? '').toUpperCase() === 'CANCELLED') continue
    if ((event['TRANSP']?.[0]?.value ?? '').toUpperCase() === 'TRANSPARENT') continue
    const start = parseStamp(event['DTSTART']?.[0], zone)
    if (!start) continue
    const end = parseStamp(event['DTEND']?.[0], zone)
    const duration =
      end !== null
        ? end.ms - start.ms
        : (parseDuration(event['DURATION']?.[0]?.value) ?? (start.allDay ? 86_400_000 : 0))
    if (duration <= 0 || duration > MAX_SPAN_MS) continue
    const rule = event['RRULE']?.[0]?.value
    const isOverride = Boolean(event['RECURRENCE-ID'])
    const excluded = new Set<number>()
    for (const prop of event['EXDATE'] ?? [])
      for (const value of prop.value.split(',')) {
        const stamp = parseStamp({ value, params: prop.params }, zone)
        if (stamp) excluded.add(stamp.ms)
      }
    const replaced =
      (!isOverride && overrides.get(event['UID']?.[0]?.value ?? '')) || new Set<number>()
    const starts = rule && !isOverride ? expand(start, rule, from - duration, to, zone) : [start.ms]
    for (const ms of starts) {
      if (excluded.has(ms) || replaced.has(ms)) continue
      if (ms + duration <= from || ms >= to) continue
      busy.push({
        startsAt: new Date(ms).toISOString(),
        endsAt: new Date(ms + duration).toISOString(),
      })
      if (busy.length >= MAX_INSTANCES) break
    }
    if (busy.length >= MAX_INSTANCES) break
  }
  return busy.sort((a, b) => a.startsAt.localeCompare(b.startsAt))
}
