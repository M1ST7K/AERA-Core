import type { InboxMessage } from '@aera/db'
import { zoneParts } from './calendar'

/**
 * The inbox chat bot: answers a client right away while managers are busy or off. It greets a new
 * chat, says when the team is back outside working hours, and answers common questions by keyword.
 * It never replies to old history, never to its own messages, and steps aside while a manager is
 * writing in the chat.
 */

export type BotRule = { keywords: string[]; reply: string }
export type BotSettings = {
  enabled: boolean
  /** Shown to managers as the author of the bot's messages. */
  name: string
  greeting: { enabled: boolean; text: string }
  offHours: {
    enabled: boolean
    text: string
    timezone: string
    /** ISO weekdays, 1 = Monday. */
    days: number[]
    start: string
    end: string
  }
  rules: BotRule[]
  /** null: every channel. */
  channelIds: string[] | null
}

export const BOT_LIMITS = { text: 1000, rules: 30, keywords: 20, keyword: 60, name: 40 } as const
/** A manager who wrote this recently is in the chat; the bot keeps quiet. */
export const BOT_MANAGER_QUIET_MS = 30 * 60_000
/** Inbound messages older than this are history (first sync), not a live client. */
export const BOT_FRESH_MS = 10 * 60_000
const OFF_HOURS_REPEAT_MS = 12 * 3_600_000
const RULE_REPEAT_MS = 24 * 3_600_000

export const defaultBotSettings = (): BotSettings => ({
  enabled: false,
  name: 'Бот',
  greeting: {
    enabled: true,
    text: 'Здравствуйте! Спасибо, что написали. Менеджер ответит в ближайшее время.',
  },
  offHours: {
    enabled: true,
    text: 'Здравствуйте! Сейчас мы не на связи, ответим в рабочее время: пн–пт с 9:00 до 18:00.',
    timezone: 'Europe/Moscow',
    days: [1, 2, 3, 4, 5],
    start: '09:00',
    end: '18:00',
  },
  rules: [],
  channelIds: null,
})

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/
const minutesOf = (value: string) => {
  const match = TIME.exec(value)
  return match ? Number(match[1]) * 60 + Number(match[2]) : null
}

const validZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export class BotSettingsError extends Error {
  constructor(readonly fields: Record<string, string>) {
    super('BOT_SETTINGS_INVALID')
  }
}

/** Validates a settings document from the cabinet; unknown keys are dropped. */
export function parseBotSettings(raw: unknown): BotSettings {
  const fields: Record<string, string> = {}
  const body =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const base = defaultBotSettings()
  const obj = (value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  const text = (value: unknown, field: string, required: boolean) => {
    const out = typeof value === 'string' ? value.trim() : ''
    if (out.length > BOT_LIMITS.text) fields[field] = 'TOO_LONG'
    else if (required && !out) fields[field] = 'REQUIRED'
    return out.slice(0, BOT_LIMITS.text)
  }
  const enabled = body['enabled'] === true
  const name =
    (typeof body['name'] === 'string' ? body['name'].trim().slice(0, BOT_LIMITS.name) : '') ||
    base.name
  const g = obj(body['greeting'])
  const greetingOn = g['enabled'] === true
  const greeting = { enabled: greetingOn, text: text(g['text'], 'greeting', greetingOn) }
  const o = obj(body['offHours'])
  const offOn = o['enabled'] === true
  const timezone =
    typeof o['timezone'] === 'string' && validZone(o['timezone']) ? o['timezone'] : null
  if (offOn && !timezone) fields['timezone'] = 'INVALID'
  const days = Array.isArray(o['days'])
    ? [
        ...new Set(o['days'].filter((d): d is number => Number.isInteger(d) && d >= 1 && d <= 7)),
      ].sort()
    : []
  const start = typeof o['start'] === 'string' ? o['start'] : ''
  const end = typeof o['end'] === 'string' ? o['end'] : ''
  const startMin = minutesOf(start)
  const endMin = minutesOf(end)
  if (offOn && (startMin === null || endMin === null || startMin >= endMin))
    fields['hours'] = 'INVALID'
  if (offOn && days.length === 0) fields['days'] = 'REQUIRED'
  const offHours = {
    enabled: offOn,
    text: text(o['text'], 'offHours', offOn),
    timezone: timezone ?? base.offHours.timezone,
    days: days.length ? days : base.offHours.days,
    start: startMin === null ? base.offHours.start : start,
    end: endMin === null ? base.offHours.end : end,
  }
  const rawRules = Array.isArray(body['rules']) ? body['rules'] : []
  if (rawRules.length > BOT_LIMITS.rules) fields['rules'] = 'TOO_MANY'
  const rules: BotRule[] = rawRules.slice(0, BOT_LIMITS.rules).flatMap((value, index) => {
    const rule = obj(value)
    const keywords = (Array.isArray(rule['keywords']) ? rule['keywords'] : [])
      .filter((k): k is string => typeof k === 'string')
      .map((k) => k.trim().slice(0, BOT_LIMITS.keyword))
      .filter(Boolean)
      .slice(0, BOT_LIMITS.keywords)
    const reply = text(rule['reply'], `rules.${index}.reply`, true)
    if (keywords.length === 0) fields[`rules.${index}.keywords`] = 'REQUIRED'
    return keywords.length && reply ? [{ keywords, reply }] : []
  })
  const channelIds = Array.isArray(body['channelIds'])
    ? [
        ...new Set(
          body['channelIds'].filter(
            (id): id is string => typeof id === 'string' && id.length <= 80,
          ),
        ),
      ].slice(0, 50)
    : null
  if (Object.keys(fields).length) throw new BotSettingsError(fields)
  return { enabled, name, greeting, offHours, rules, channelIds }
}

/** Saved documents are trusted less than fresh input: a broken one falls back to «off». */
export function storedBotSettings(raw: Record<string, unknown> | null): BotSettings {
  if (!raw) return defaultBotSettings()
  try {
    return parseBotSettings(raw)
  } catch {
    return { ...defaultBotSettings(), enabled: false }
  }
}

const normalize = (value: string) => value.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ')

export function isWorkingTime(settings: BotSettings['offHours'], at: Date): boolean {
  const parts = zoneParts(at.getTime(), settings.timezone)
  const start = minutesOf(settings.start) ?? 0
  const end = minutesOf(settings.end) ?? 24 * 60
  return settings.days.includes(parts.weekday) && parts.minutes >= start && parts.minutes < end
}

/**
 * What the bot says to one fresh inbound message. `history` is the chat oldest-first and already
 * includes that message. Returns the texts to send, in order (at most two).
 */
export function botReplies(input: {
  settings: BotSettings
  channelId: string
  history: readonly InboxMessage[]
  inbound: InboxMessage
  now: Date
}): string[] {
  const { settings, history, inbound, now } = input
  if (!settings.enabled) return []
  if (settings.channelIds && !settings.channelIds.includes(input.channelId)) return []
  if (now.getTime() - Date.parse(inbound.sentAt) > BOT_FRESH_MS) return []
  const at = now.getTime()
  const outgoing = history.filter((item) => item.direction === 'out')
  // The bot's own messages carry no user and its name; anything else outgoing is a manager,
  // including replies typed in the messenger app itself (echoes).
  const fromBot = (item: InboxMessage) => !item.authorUserId && item.authorName === settings.name
  const managerActive = outgoing.some(
    (item) => !fromBot(item) && at - Date.parse(item.sentAt) < BOT_MANAGER_QUIET_MS,
  )
  if (managerActive) return []
  const saidRecently = (text: string, window: number) =>
    outgoing.some((item) => item.body === text && at - Date.parse(item.sentAt) < window)
  const replies: string[] = []
  const firstContact =
    history.filter((item) => item.direction === 'in').length === 1 && outgoing.length === 0
  const working = isWorkingTime(settings.offHours, now)
  if (settings.offHours.enabled && !working) {
    if (!saidRecently(settings.offHours.text, OFF_HOURS_REPEAT_MS))
      replies.push(settings.offHours.text)
  } else if (firstContact && settings.greeting.enabled) replies.push(settings.greeting.text)
  const text = normalize(inbound.body)
  if (text) {
    const rule = settings.rules.find((item) =>
      item.keywords.some((keyword) => text.includes(normalize(keyword))),
    )
    if (rule && !saidRecently(rule.reply, RULE_REPEAT_MS) && !replies.includes(rule.reply))
      replies.push(rule.reply)
  }
  return replies.slice(0, 2)
}
