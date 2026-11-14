import { createHash, randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { InboxStore, MailMessage, MailStore } from '@aera/db'
import {
  crmDisplayName,
  workspaceRoleHasPermission,
  type CrmRecord,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import type { CrmService } from './crm-service'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { nextSendTime, renderMergeFields } from './sequences'

/**
 * Рассылки (HubSpot Marketing Email, amoCRM «Рассылки», Kommo Broadcasting): one message to a
 * segment of clients by email (from the manager's own mailbox, with open tracking and an
 * unsubscribe link) or in WhatsApp/Telegram (into the chat the client already has with the
 * business, so nobody gets a message from a number they never wrote to).
 *
 * Campaigns, the opt-out list and unsubscribe links live in `workspace_documents`. A one-minute
 * sender works in small batches inside 09:00–21:00 of the workspace time zone, never sends one
 * recipient twice (the row is marked before the send), and skips anyone who opted out, even
 * after the campaign was started.
 */

export const BROADCAST_COLLECTION = 'broadcast'
const QUEUE_COLLECTION = 'broadcast_queue'
const QUEUE_ID = 'active'
export const OPTOUT_COLLECTION = 'broadcast_optout'
const UNSUB_COLLECTION = 'broadcast_unsub'
export const CONSENT_COLLECTION = 'broadcast_consent'
const CONSENT_EVIDENCE = /^[A-Za-z0-9._:/-]{8,256}$/

export const BROADCAST_CHANNELS = ['email', 'whatsapp', 'telegram', 'any_chat'] as const
export type BroadcastChannel = (typeof BROADCAST_CHANNELS)[number]

type MarketingConsent = {
  contactId: string
  channel: BroadcastChannel
  scope: 'marketing'
  addressHash: string | null
  evidenceRef: string
  grantedAt: string
  recordedAt: string
  recordedBy: string
}

const consentId = (contactId: string, channel: BroadcastChannel) => `${contactId}_${channel}`

/** A verified server record is required; past contact or an existing chat is not consent. */
function validMarketingConsent(
  value: unknown,
  contactId: string,
  channel: BroadcastChannel,
  address: string | null,
  at: Date,
): boolean {
  if (!value || typeof value !== 'object') return false
  const row = value as Partial<MarketingConsent>
  if (
    row.contactId !== contactId ||
    row.channel !== channel ||
    row.scope !== 'marketing' ||
    typeof row.evidenceRef !== 'string' ||
    !CONSENT_EVIDENCE.test(row.evidenceRef) ||
    typeof row.grantedAt !== 'string'
  ) return false
  const grantedAt = Date.parse(row.grantedAt)
  if (!Number.isFinite(grantedAt) || grantedAt > at.getTime()) return false
  const normalizedAddress = address?.trim().toLowerCase() ?? null
  if (channel === 'email' && (!normalizedAddress || !EMAIL.test(normalizedAddress))) return false
  return row.addressHash === (channel === 'email' ? hashToken(normalizedAddress!) : null)
}

async function hasMarketingConsent(
  repo: WorkspaceRepository,
  contactId: string,
  channel: BroadcastChannel,
  address: string | null,
  at: Date,
): Promise<boolean> {
  const stored = await repo.getWorkspaceDocument(CONSENT_COLLECTION, consentId(contactId, channel))
  return validMarketingConsent(stored?.doc, contactId, channel, address, at)
}

export const BROADCAST_LIMITS = {
  recipients: 2000,
  stageDeals: 500,
  /** Per campaign per minute: mailboxes and WhatsApp numbers get flagged when they burst. */
  perTick: { email: 20, whatsapp: 10, telegram: 25, any_chat: 15 } as Record<
    BroadcastChannel,
    number
  >,
  /** Per campaign per day for email: well under Yandex/Mail.ru/Gmail sender limits. */
  emailsPerDay: 400,
  /** Opens/replies re-read per campaign per pass, and how often a pass runs. */
  refreshPerPass: 200,
  refreshEveryMs: 15 * 60_000,
  body: 4000,
  subject: 200,
  name: 120,
} as const

const SEND_WINDOW = { days: [1, 2, 3, 4, 5, 6, 7], from: '09:00', to: '21:00' }
const DAY = 86_400_000
const MESSENGER_TRANSPORTS: Record<Exclude<BroadcastChannel, 'email'>, readonly string[]> = {
  whatsapp: ['whatsapp'],
  telegram: ['telegram'],
  any_chat: ['whatsapp', 'telegram', 'max', 'vk', 'instagram', 'facebook', 'avito'],
}
const STOP_WORD = /^\s*(стоп|stop|отписаться|unsubscribe)\s*[.!]?\s*$/i

export const isBroadcastStopWord = (text: string) => STOP_WORD.test(text)

export type BroadcastSegment = {
  tagId: string | null
  ownerUserId: string | null
  /** Clients with a deal on this stage (e.g. «Купил повторно» or «Не купил»). */
  stageId: string | null
}

export type BroadcastRecipient = {
  contactId: string
  name: string
  /** Email, or the chat it went to; null until sent for chats. */
  address: string | null
  state: 'pending' | 'sending' | 'sent' | 'failed' | 'skipped'
  reason: string | null
  at: string | null
  mailMessageId: string | null
  conversationId: string | null
  openedAt: string | null
  repliedAt: string | null
  checkedAt: string | null
}

export type Broadcast = {
  id: string
  name: string
  channel: BroadcastChannel
  subject: string | null
  body: string
  segment: BroadcastSegment
  status: 'draft' | 'sending' | 'done' | 'cancelled'
  senderUserId: string
  createdBy: string
  createdAt: string
  updatedAt: string
  startedAt: string | null
  finishedAt: string | null
  /** Last pass over opens and replies; they are re-read every 15 minutes, not every tick. */
  refreshedAt?: string | null
  recipients: BroadcastRecipient[]
}

export type BroadcastStats = {
  total: number
  pending: number
  sent: number
  failed: number
  skipped: number
  opened: number | null
  replied: number
}

export type MessengerSend = (input: {
  workspaceId: string
  contactId: string
  transports: readonly string[]
  text: string
  userId: string
}) => Promise<
  | { state: 'sent'; conversationId: string; address: string }
  | { state: 'failed'; conversationId: string; address: string; error: string }
  | { state: 'no_chat' }
>

export type MailSend = (
  workspaceId: string,
  userId: string,
  body: Record<string, unknown>,
) => Promise<MailMessage>

export type BroadcastDeps = {
  auth: AuthService
  store: Pick<TenantStore, 'listMemberships' | 'forWorkspace'>
  crm: CrmService
  mailSend?: MailSend
  mail?: Pick<MailStore, 'listMessages' | 'listAccounts'>
  messenger?: MessengerSend
  inbox?: Pick<InboxStore, 'listConversations' | 'getConversation'>
  /** The public site, for unsubscribe links (https://aera-platform.ru). */
  siteOrigin?: string
  now?: () => Date
  log?: (message: string, fields: Record<string, unknown>) => void
}

const invalid = (fields: Record<string, string>) =>
  new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', fields)
const notFound = () => new HttpError(404, 'NOT_FOUND', 'errors.notFound')
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')
const TOKEN = /^[A-Za-z0-9_-]{20,80}$/
const ID = /^[A-Za-z0-9_-]{1,80}$/

const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null

export function broadcastStats(item: Broadcast): BroadcastStats {
  const count = (state: BroadcastRecipient['state']) =>
    item.recipients.filter((row) => row.state === state).length
  return {
    total: item.recipients.length,
    pending: count('pending') + count('sending'),
    sent: count('sent'),
    failed: count('failed'),
    skipped: count('skipped'),
    // Chats have no reliable read receipts across providers: unknown, not zero.
    opened:
      item.channel === 'email'
        ? item.recipients.filter((row) => row.openedAt !== null).length
        : null,
    replied: item.recipients.filter((row) => row.repliedAt !== null).length,
  }
}

// --- Storage --------------------------------------------------------------------------------

async function readBroadcast(repo: WorkspaceRepository, id: string): Promise<Broadcast | null> {
  const doc = await repo.getWorkspaceDocument(BROADCAST_COLLECTION, id)
  return doc ? (doc.doc as unknown as Broadcast) : null
}

async function writeBroadcast(repo: WorkspaceRepository, item: Broadcast) {
  await repo.putWorkspaceDocument({
    workspaceId: repo.workspaceId,
    collection: BROADCAST_COLLECTION,
    id: item.id,
    doc: item as unknown as Record<string, unknown>,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  })
}

async function readQueue(repo: WorkspaceRepository): Promise<string[]> {
  const doc = await repo.getWorkspaceDocument(QUEUE_COLLECTION, QUEUE_ID)
  const ids = (doc?.doc as { ids?: unknown } | undefined)?.ids
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
}

async function writeQueue(repo: WorkspaceRepository, ids: string[], at: string) {
  await repo.putWorkspaceDocument({
    workspaceId: repo.workspaceId,
    collection: QUEUE_COLLECTION,
    id: QUEUE_ID,
    doc: { ids },
    createdAt: at,
    updatedAt: at,
  })
}

async function optedOut(repo: WorkspaceRepository): Promise<Set<string>> {
  return new Set((await repo.listWorkspaceDocuments(OPTOUT_COLLECTION)).map((doc) => doc.id))
}

/** Puts one client on the do-not-message list; repeated calls keep the first date. */
export async function optOutContact(
  repo: WorkspaceRepository,
  contactId: string,
  source: 'email' | 'chat' | 'manager',
  at: string,
) {
  if (await repo.getWorkspaceDocument(OPTOUT_COLLECTION, contactId)) return
  await repo.putWorkspaceDocument({
    workspaceId: repo.workspaceId,
    collection: OPTOUT_COLLECTION,
    id: contactId,
    doc: { source, at },
    createdAt: at,
    updatedAt: at,
  })
}

// --- Audience -------------------------------------------------------------------------------

async function segmentContacts(
  crm: CrmService,
  workspaceId: string,
  segment: BroadcastSegment,
): Promise<CrmRecord[]> {
  const out = new Map<string, CrmRecord>()
  if (segment.stageId) {
    let cursor: string | undefined
    let seen = 0
    do {
      const page = await crm.list(workspaceId, 'deal', {
        stageId: segment.stageId,
        ...(segment.ownerUserId ? { ownerUserId: segment.ownerUserId } : {}),
        sort: 'updatedAt',
        direction: 'desc',
        limit: 100,
        ...(cursor ? { cursor } : {}),
      })
      for (const deal of page.items) {
        seen += 1
        const detail = await crm.get(workspaceId, 'deal', deal.id)
        for (const link of detail.associations) {
          if (link.deletedAt) continue
          const other =
            link.fromType === 'deal' && link.fromId === deal.id
              ? { type: link.toType, id: link.toId }
              : { type: link.fromType, id: link.fromId }
          if (other.type !== 'contact' || out.has(other.id)) continue
          const contact = await crm.store.getRecord(workspaceId, 'contact', other.id)
          if (!contact || contact.deletedAt) continue
          if (segment.tagId && !(contact.tagIds ?? []).includes(segment.tagId)) continue
          out.set(contact.id, contact)
        }
      }
      cursor = page.nextCursor ?? undefined
    } while (cursor && seen < BROADCAST_LIMITS.stageDeals && out.size < BROADCAST_LIMITS.recipients)
    return [...out.values()].slice(0, BROADCAST_LIMITS.recipients)
  }
  let cursor: string | undefined
  do {
    const page = await crm.list(workspaceId, 'contact', {
      ...(segment.tagId ? { tagId: segment.tagId } : {}),
      ...(segment.ownerUserId ? { ownerUserId: segment.ownerUserId } : {}),
      sort: 'createdAt',
      direction: 'asc',
      limit: 100,
      ...(cursor ? { cursor } : {}),
    })
    for (const contact of page.items) if (!contact.deletedAt) out.set(contact.id, contact)
    cursor = page.nextCursor ?? undefined
  } while (cursor && out.size < BROADCAST_LIMITS.recipients)
  return [...out.values()].slice(0, BROADCAST_LIMITS.recipients)
}

const EMAIL = /^[^\s@<>()",;:]{1,64}@[^\s@<>()",;:]{1,253}\.[a-z]{2,24}$/i

type Audience = {
  reachable: BroadcastRecipient[]
  noAddress: number
  noConsent: number
  optedOut: number
  total: number
  capped: boolean
}

async function buildAudience(
  deps: BroadcastDeps,
  repo: WorkspaceRepository,
  channel: BroadcastChannel,
  segment: BroadcastSegment,
): Promise<Audience> {
  const workspaceId = repo.workspaceId
  const contacts = await segmentContacts(deps.crm, workspaceId, segment)
  const blocked = await optedOut(repo)
  // A single tenant-scoped read avoids one database round-trip per recipient.
  const consentDocs = await repo.listWorkspaceDocuments(CONSENT_COLLECTION)
  const consentMap = new Map(consentDocs.map((doc) => [doc.id, doc.doc]))
  let chats: Set<string> | null = null
  if (channel !== 'email') {
    const transports = MESSENGER_TRANSPORTS[channel]
    chats = new Set(
      (deps.inbox ? await deps.inbox.listConversations(workspaceId, { limit: 5000 }) : [])
        .filter((item) => item.contactId && transports.includes(item.transport))
        .map((item) => item.contactId as string),
    )
  }
  const reachable: BroadcastRecipient[] = []
  let noAddress = 0
  let noConsent = 0
  let optedOutCount = 0
  const emails = new Set<string>()
  for (const contact of contacts) {
    if (blocked.has(contact.id)) {
      optedOutCount += 1
      continue
    }
    let address: string | null = null
    if (channel === 'email') {
      const email = contact.objectType === 'contact' ? contact.email?.trim().toLowerCase() : null
      if (!email || !EMAIL.test(email) || emails.has(email)) {
        noAddress += 1
        continue
      }
      emails.add(email)
      address = email
    } else if (!chats?.has(contact.id)) {
      noAddress += 1
      continue
    }
    if (!validMarketingConsent(consentMap.get(consentId(contact.id, channel)), contact.id, channel, address, (deps.now ?? (() => new Date()))())) {
      noConsent += 1
      continue
    }
    reachable.push({
      contactId: contact.id,
      name: crmDisplayName(contact),
      address,
      state: 'pending',
      reason: null,
      at: null,
      mailMessageId: null,
      conversationId: null,
      openedAt: null,
      repliedAt: null,
      checkedAt: null,
    })
  }
  return {
    reachable,
    noAddress,
    noConsent,
    optedOut: optedOutCount,
    total: contacts.length,
    capped: contacts.length >= BROADCAST_LIMITS.recipients,
  }
}

// --- Sender ---------------------------------------------------------------------------------

function footer(channel: BroadcastChannel, ru: boolean, unsubscribeUrl: string | null) {
  if (channel === 'email')
    return unsubscribeUrl
      ? ru
        ? `\n\n—\nВы получили это письмо как клиент компании. Отписаться: ${unsubscribeUrl}`
        : `\n\n—\nYou received this as our client. Unsubscribe: ${unsubscribeUrl}`
      : ''
  return ru ? '\n\nЧтобы не получать рассылки, ответьте СТОП.' : '\n\nReply STOP to opt out.'
}

/** One sending pass for one workspace: a batch per active campaign, opens and replies refreshed. */
export async function runBroadcastBatch(
  deps: BroadcastDeps,
  repo: WorkspaceRepository,
  at: Date,
): Promise<number> {
  const queue = await readQueue(repo)
  if (!queue.length) return 0
  const workspace = await repo.getWorkspace()
  if ((workspace.status ?? 'active') !== 'active') return 0
  const ru = (workspace.locale ?? 'ru').startsWith('ru')
  const zone = workspace.timezone || 'Europe/Moscow'
  const inWindow = nextSendTime(at.getTime(), SEND_WINDOW, zone) <= at.getTime()
  const blocked = await optedOut(repo)
  const remaining: string[] = []
  let handled = 0
  for (const id of queue) {
    const item = await readBroadcast(repo, id)
    if (!item || item.status === 'draft') continue
    const before = JSON.stringify(item.recipients)
    if (item.status === 'sending' && inWindow)
      handled += await sendSome(deps, repo, item, at, ru, blocked)
    const refreshed = item.refreshedAt ? Date.parse(item.refreshedAt) : 0
    if (at.getTime() - refreshed >= BROADCAST_LIMITS.refreshEveryMs) {
      await refreshResponses(deps, repo, item, at)
      item.refreshedAt = at.toISOString()
    }
    const left = item.recipients.some((row) => row.state === 'pending' || row.state === 'sending')
    if (item.status === 'sending' && !left) {
      item.status = 'done'
      item.finishedAt = at.toISOString()
    }
    if (before !== JSON.stringify(item.recipients) || item.finishedAt === at.toISOString()) {
      item.updatedAt = at.toISOString()
      await writeBroadcast(repo, item)
    }
    // Keep refreshing opens and replies for two weeks after the last send.
    const lastAt = item.finishedAt ? Date.parse(item.finishedAt) : at.getTime()
    if (left || at.getTime() - lastAt < 14 * DAY) remaining.push(id)
  }
  if (remaining.join() !== queue.join()) await writeQueue(repo, remaining, at.toISOString())
  return handled
}

async function sendSome(
  deps: BroadcastDeps,
  repo: WorkspaceRepository,
  item: Broadcast,
  at: Date,
  ru: boolean,
  blocked: Set<string>,
): Promise<number> {
  const workspaceId = repo.workspaceId
  let budget = BROADCAST_LIMITS.perTick[item.channel]
  if (item.channel === 'email') {
    const since = at.getTime() - DAY
    const today = item.recipients.filter(
      (row) => row.state === 'sent' && row.at && Date.parse(row.at) > since,
    ).length
    budget = Math.min(budget, BROADCAST_LIMITS.emailsPerDay - today)
  }
  const sender = (await deps.store.listMemberships(item.senderUserId)).find(
    (member) => member.workspaceId === workspaceId && member.status === 'active',
  )
  let sent = 0
  for (const row of item.recipients) {
    if (budget <= 0) break
    // A row left in «sending» by a crash is not retried: one message at most per client.
    if (row.state === 'sending') {
      row.state = 'failed'
      row.reason = 'INTERRUPTED'
      continue
    }
    if (row.state !== 'pending') continue
    const stamp = at.toISOString()
    if (!sender) {
      Object.assign(row, { state: 'failed', reason: 'SENDER_LEFT', at: stamp })
      continue
    }
    if (blocked.has(row.contactId)) {
      Object.assign(row, { state: 'skipped', reason: 'OPTED_OUT', at: stamp })
      continue
    }
    const contact = await deps.crm.store.getRecord(workspaceId, 'contact', row.contactId)
    if (!contact || contact.deletedAt) {
      Object.assign(row, { state: 'skipped', reason: 'CONTACT_DELETED', at: stamp })
      continue
    }
    const person = contact.objectType === 'contact' ? contact : null
    // A campaign queue is not authorization: recheck consent and the current address
    // immediately before each send, after any unsubscribe or CRM address change.
    const currentAddress = item.channel === 'email' ? (person?.email?.trim().toLowerCase() ?? null) : null
    if (
      (await repo.getWorkspaceDocument(OPTOUT_COLLECTION, row.contactId)) ||
      (item.channel === 'email' && currentAddress !== row.address) ||
      !(await hasMarketingConsent(repo, row.contactId, item.channel, currentAddress, at))
    ) {
      Object.assign(row, { state: 'skipped', reason: 'NO_MARKETING_CONSENT', at: stamp })
      continue
    }
    const values = {
      first_name: person?.firstName ?? null,
      last_name: person?.lastName ?? null,
      name: crmDisplayName(contact),
    }
    budget -= 1
    row.state = 'sending'
    await writeBroadcast(repo, item)
    try {
      if (item.channel === 'email') {
        if (!deps.mailSend || !row.address) throw new HttpError(409, 'MAIL_ACCOUNT_REQUIRED', '')
        let unsubscribeUrl: string | null = null
        if (deps.siteOrigin) {
          const token = randomUUID().replace(/-/g, '') + randomUUID().slice(0, 8)
          await repo.putWorkspaceDocument({
            workspaceId,
            collection: UNSUB_COLLECTION,
            id: hashToken(token),
            doc: { contactId: row.contactId, broadcastId: item.id },
            createdAt: stamp,
            updatedAt: stamp,
          })
          unsubscribeUrl = `${deps.siteOrigin}/u/${workspaceId}/${token}`
        }
        const message = await deps.mailSend(workspaceId, item.senderUserId, {
          to: row.address,
          subject: renderMergeFields(item.subject ?? item.name, values)
            .replace(/[\r\n]+/g, ' ')
            .slice(0, 300),
          text: renderMergeFields(item.body, values) + footer('email', ru, unsubscribeUrl),
          contactId: row.contactId,
          track: true,
        })
        Object.assign(row, {
          state: message.status === 'sent' ? 'sent' : 'failed',
          reason: message.status === 'sent' ? null : (message.error ?? 'SEND_FAILED'),
          at: message.sentAt,
          mailMessageId: message.id,
        })
      } else {
        if (!deps.messenger) throw new HttpError(409, 'INBOX_UNAVAILABLE', '')
        const result = await deps.messenger({
          workspaceId,
          contactId: row.contactId,
          transports: MESSENGER_TRANSPORTS[item.channel],
          text: renderMergeFields(item.body, values) + footer(item.channel, ru, null),
          userId: item.senderUserId,
        })
        if (result.state === 'no_chat')
          Object.assign(row, { state: 'skipped', reason: 'NO_CHAT', at: stamp })
        else
          Object.assign(row, {
            state: result.state,
            reason: result.state === 'failed' ? result.error : null,
            at: stamp,
            conversationId: result.conversationId,
            address: result.address,
          })
      }
      if ((row.state as BroadcastRecipient['state']) === 'sent') sent += 1
    } catch (error) {
      Object.assign(row, {
        state: 'failed',
        reason: error instanceof HttpError ? error.code : 'SEND_FAILED',
        at: stamp,
      })
    }
  }
  return sent
}

async function refreshResponses(
  deps: BroadcastDeps,
  repo: WorkspaceRepository,
  item: Broadcast,
  at: Date,
) {
  const due = item.recipients
    .filter((row) => row.state === 'sent' && row.at && !(row.openedAt && row.repliedAt))
    .sort((left, right) => (left.checkedAt ?? '').localeCompare(right.checkedAt ?? ''))
    .slice(0, BROADCAST_LIMITS.refreshPerPass)
  for (const row of due) {
    row.checkedAt = at.toISOString()
    const sentAt = row.at as string
    if (item.channel === 'email' && deps.mail) {
      const letters = await deps.mail.listMessages(repo.workspaceId, {
        contactId: row.contactId,
        limit: 30,
      })
      const own = letters.find((letter) => letter.id === row.mailMessageId)
      if (own?.openedAt && !row.openedAt) row.openedAt = own.openedAt
      const answer = letters.find((letter) => letter.direction === 'in' && letter.sentAt > sentAt)
      if (answer && !row.repliedAt) row.repliedAt = answer.sentAt
    } else if (row.conversationId && deps.inbox) {
      const chat = await deps.inbox.getConversation(repo.workspaceId, row.conversationId)
      if (chat && chat.lastDirection === 'in' && chat.lastMessageAt > sentAt && !row.repliedAt)
        row.repliedAt = chat.lastMessageAt
    }
  }
}

export function startBroadcastScheduler(
  deps: BroadcastDeps & { tenants: TenantStore; intervalMs?: number },
) {
  const now = deps.now ?? (() => new Date())
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      for (const workspaceId of await deps.tenants.listWorkspaceIds()) {
        try {
          await runBroadcastBatch(deps, await deps.tenants.forWorkspace(workspaceId), now())
        } catch (error) {
          deps.log?.('broadcasts.batch_failed', {
            workspaceId,
            error: error instanceof Error ? error.message.slice(0, 200) : 'unknown',
          })
        }
      }
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void tick(), deps.intervalMs ?? 60_000)
  timer.unref?.()
  return () => clearInterval(timer)
}

// --- Routes ---------------------------------------------------------------------------------

function parseSegment(value: unknown): BroadcastSegment {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const pick = (key: string) => {
    const item = raw[key]
    if (item === undefined || item === null || item === '') return null
    if (typeof item !== 'string' || !ID.test(item)) throw invalid({ [`segment.${key}`]: 'INVALID' })
    return item
  }
  return { tagId: pick('tagId'), ownerUserId: pick('ownerUserId'), stageId: pick('stageId') }
}

function parseDraft(body: Record<string, unknown>, current: Broadcast | null) {
  const problems: Record<string, string> = {}
  const name = text(body['name'] ?? current?.name, BROADCAST_LIMITS.name)
  const channel = (body['channel'] ?? current?.channel) as BroadcastChannel
  const message =
    typeof (body['body'] ?? current?.body) === 'string'
      ? String(body['body'] ?? current?.body).trim()
      : ''
  const subject = text(body['subject'] ?? current?.subject, BROADCAST_LIMITS.subject)
  if (!name) problems['name'] = 'REQUIRED'
  if (!BROADCAST_CHANNELS.includes(channel)) problems['channel'] = 'INVALID'
  if (!message) problems['body'] = 'REQUIRED'
  else if (message.length > BROADCAST_LIMITS.body) problems['body'] = 'TOO_LONG'
  if (channel === 'email' && !subject) problems['subject'] = 'REQUIRED'
  if (Object.keys(problems).length) throw invalid(problems)
  const segment =
    body['segment'] !== undefined
      ? parseSegment(body['segment'])
      : (current?.segment ?? { tagId: null, ownerUserId: null, stageId: null })
  return {
    name: name as string,
    channel,
    body: message,
    subject: channel === 'email' ? subject : null,
    segment,
  }
}

const summary = (item: Broadcast) => ({
  id: item.id,
  name: item.name,
  channel: item.channel,
  subject: item.subject,
  body: item.body,
  segment: item.segment,
  status: item.status,
  senderUserId: item.senderUserId,
  createdAt: item.createdAt,
  updatedAt: item.updatedAt,
  startedAt: item.startedAt,
  finishedAt: item.finishedAt,
  stats: broadcastStats(item),
})

export function registerBroadcastRoutes(app: Hono<Env>, deps: BroadcastDeps) {
  const now = deps.now ?? (() => new Date())
  const access = async (c: Context<Env>, permission: WorkspacePermission) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId') ?? ''
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: permission })
    return { repo: await deps.store.forWorkspace(workspaceId), userId }
  }
  const load = async (repo: WorkspaceRepository, id: string) => {
    const item = ID.test(id) ? await readBroadcast(repo, id) : null
    if (!item) throw notFound()
    return item
  }
  const base = '/workspaces/:workspaceId/broadcasts'

  app.get(base, async (c) => {
    const { repo, userId } = await access(c, 'crm.read')
    // Emails go from the sender's own mailbox, so «email ready» means this person has one.
    const mailbox = deps.mail
      ? (await deps.mail.listAccounts(repo.workspaceId)).some((item) => item.userId === userId)
      : false
    const items = (await repo.listWorkspaceDocuments(BROADCAST_COLLECTION))
      .map((doc) => doc.doc as unknown as Broadcast)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    return c.json({
      broadcasts: items.map(summary),
      optedOut: (await optedOut(repo)).size,
      channels: {
        email: Boolean(deps.mailSend) && mailbox,
        chats: Boolean(deps.messenger),
        unsubscribeLinks: Boolean(deps.siteOrigin),
      },
    })
  })

  // What a segment can be built from: tags and deal stages.
  app.get(`${base}/options`, async (c) => {
    const { repo } = await access(c, 'crm.read')
    const [tags, pipelines] = await Promise.all([
      deps.crm.store.listTags(repo.workspaceId),
      deps.crm.listPipelines(repo.workspaceId),
    ])
    return c.json({
      tags: tags.map((tag) => ({ id: tag.id, name: tag.name })),
      pipelines: pipelines.map((pipeline) => ({
        id: pipeline.id,
        name: pipeline.name,
        stages: pipeline.stages.map((stage) => ({ id: stage.id, name: stage.name })),
      })),
    })
  })

  // How many clients a segment reaches on a channel, before anything is saved or sent.
  app.post(`${base}/preview`, async (c) => {
    const { repo } = await access(c, 'crm.read')
    const body = await jsonObject(c)
    const channel = body['channel'] as BroadcastChannel
    if (!BROADCAST_CHANNELS.includes(channel)) throw invalid({ channel: 'INVALID' })
    const audience = await buildAudience(deps, repo, channel, parseSegment(body['segment']))
    return c.json({
      preview: {
        reachable: audience.reachable.length,
        noAddress: audience.noAddress,
        noConsent: audience.noConsent,
        optedOut: audience.optedOut,
        total: audience.total,
        capped: audience.capped,
        sample: audience.reachable.slice(0, 5).map((row) => row.name),
      },
    })
  })

  app.post(base, async (c) => {
    const { repo, userId } = await access(c, 'crm.write')
    const draft = parseDraft(await jsonObject(c), null)
    const at = now().toISOString()
    const item: Broadcast = {
      id: `bc_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      ...draft,
      status: 'draft',
      senderUserId: userId,
      createdBy: userId,
      createdAt: at,
      updatedAt: at,
      startedAt: null,
      finishedAt: null,
      recipients: [],
    }
    await writeBroadcast(repo, item)
    return c.json({ broadcast: summary(item) }, 201)
  })

  app.get(`${base}/:broadcastId`, async (c) => {
    const { repo } = await access(c, 'crm.read')
    const item = await load(repo, c.req.param('broadcastId'))
    return c.json({
      broadcast: summary(item),
      recipients: item.recipients.slice(0, 500).map((row) => ({
        contactId: row.contactId,
        name: row.name,
        address: row.address,
        state: row.state === 'sending' ? 'pending' : row.state,
        reason: row.reason,
        at: row.at,
        openedAt: row.openedAt,
        repliedAt: row.repliedAt,
      })),
    })
  })

  app.put(`${base}/:broadcastId`, async (c) => {
    const { repo } = await access(c, 'crm.write')
    const item = await load(repo, c.req.param('broadcastId'))
    if (item.status !== 'draft') throw new HttpError(409, 'BROADCAST_NOT_DRAFT', 'errors.conflict')
    Object.assign(item, parseDraft(await jsonObject(c), item), { updatedAt: now().toISOString() })
    await writeBroadcast(repo, item)
    return c.json({ broadcast: summary(item) })
  })

  app.delete(`${base}/:broadcastId`, async (c) => {
    const { repo } = await access(c, 'crm.write')
    const item = await load(repo, c.req.param('broadcastId'))
    if (item.status === 'sending') throw new HttpError(409, 'BROADCAST_SENDING', 'errors.conflict')
    await repo.deleteWorkspaceDocument(BROADCAST_COLLECTION, item.id)
    return c.body(null, 204)
  })

  // Freezes the audience and queues it; the sender takes it from the next minute.
  app.post(`${base}/:broadcastId/start`, async (c) => {
    const { repo, userId } = await access(c, 'customerLifecycle.message')
    const item = await load(repo, c.req.param('broadcastId'))
    if (item.status !== 'draft') throw new HttpError(409, 'BROADCAST_NOT_DRAFT', 'errors.conflict')
    if (item.channel === 'email' && !deps.mailSend)
      throw new HttpError(409, 'MAIL_ACCOUNT_REQUIRED', 'errors.conflict')
    if (item.channel !== 'email' && !deps.messenger)
      throw new HttpError(409, 'INBOX_UNAVAILABLE', 'errors.conflict')
    const audience = await buildAudience(deps, repo, item.channel, item.segment)
    if (!audience.reachable.length)
      throw new HttpError(409, 'BROADCAST_EMPTY_AUDIENCE', 'errors.conflict')
    const at = now().toISOString()
    Object.assign(item, {
      status: 'sending',
      senderUserId: userId,
      startedAt: at,
      updatedAt: at,
      recipients: audience.reachable,
    })
    await writeBroadcast(repo, item)
    const queue = await readQueue(repo)
    if (!queue.includes(item.id)) await writeQueue(repo, [...queue, item.id], at)
    return c.json({ broadcast: summary(item) })
  })

  app.post(`${base}/:broadcastId/cancel`, async (c) => {
    const { repo } = await access(c, 'crm.write')
    const item = await load(repo, c.req.param('broadcastId'))
    if (item.status !== 'sending')
      throw new HttpError(409, 'BROADCAST_NOT_SENDING', 'errors.conflict')
    const at = now().toISOString()
    for (const row of item.recipients)
      if (row.state === 'pending') Object.assign(row, { state: 'skipped', reason: 'CANCELLED', at })
    Object.assign(item, { status: 'cancelled', finishedAt: at, updatedAt: at })
    await writeBroadcast(repo, item)
    return c.json({ broadcast: summary(item) })
  })

  // An authorized user records a reference to prior customer consent (never inferred
  // from a CRM record or existing messenger chat). Without this proof, delivery fails closed.
  app.put(`${base}/consents/:contactId`, async (c) => {
    const { repo, userId } = await access(c, 'customerLifecycle.message')
    const contactId = c.req.param('contactId')
    if (!ID.test(contactId)) throw invalid({ contactId: 'INVALID' })
    const body = await jsonObject(c)
    const channel = body['channel']
    const evidenceRef = body['evidenceRef']
    const grantedAt = body['grantedAt']
    if (!BROADCAST_CHANNELS.includes(channel as BroadcastChannel))
      throw invalid({ channel: 'INVALID' })
    if (typeof evidenceRef !== 'string' || !CONSENT_EVIDENCE.test(evidenceRef))
      throw invalid({ evidenceRef: 'REQUIRED' })
    if (
      typeof grantedAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(grantedAt) ||
      !Number.isFinite(Date.parse(grantedAt)) ||
      Date.parse(grantedAt) > now().getTime()
    ) throw invalid({ grantedAt: 'INVALID' })
    const contact = await deps.crm.store.getRecord(repo.workspaceId, 'contact', contactId)
    if (!contact || contact.deletedAt || contact.objectType !== 'contact') throw notFound()
    if (await repo.getWorkspaceDocument(OPTOUT_COLLECTION, contactId))
      throw new HttpError(409, 'BROADCAST_CONTACT_OPTED_OUT', 'errors.conflict')
    const address = channel === 'email' ? (contact.email?.trim().toLowerCase() ?? null) : null
    if (channel === 'email' && (!address || !EMAIL.test(address)))
      throw invalid({ address: 'INVALID' })
    const at = now().toISOString()
    const id = consentId(contactId, channel as BroadcastChannel)
    const previous = await repo.getWorkspaceDocument(CONSENT_COLLECTION, id)
    const consent: MarketingConsent = {
      contactId,
      channel: channel as BroadcastChannel,
      scope: 'marketing',
      addressHash: channel === 'email' ? hashToken(address!) : null,
      evidenceRef,
      grantedAt,
      recordedAt: at,
      recordedBy: userId,
    }
    await repo.putWorkspaceDocument({
      workspaceId: repo.workspaceId,
      collection: CONSENT_COLLECTION,
      id,
      doc: consent as unknown as Record<string, unknown>,
      createdAt: previous?.createdAt ?? at,
      updatedAt: at,
    })
    return c.json({ consented: true, channel })
  })

  // A manager marks a client «не писать» by hand (asked on the phone, complained).
  app.put('/workspaces/:workspaceId/broadcast-optout/:contactId', async (c) => {
    const { repo } = await access(c, 'crm.write')
    const contactId = c.req.param('contactId')
    if (!ID.test(contactId)) throw invalid({ contactId: 'INVALID' })
    await optOutContact(repo, contactId, 'manager', now().toISOString())
    return c.json({ optedOut: true })
  })

  // --- Public unsubscribe (the link in every broadcast email) ---------------------------------
  const unsubscribe = async (workspaceId: string, token: string) => {
    if (!ID.test(workspaceId) || !TOKEN.test(token)) throw notFound()
    const repo = await deps.store.forWorkspace(workspaceId).catch(() => null)
    const doc = repo ? await repo.getWorkspaceDocument(UNSUB_COLLECTION, hashToken(token)) : null
    if (!repo || !doc) throw notFound()
    const workspace = await repo.getWorkspace()
    return {
      repo,
      contactId: String((doc.doc as { contactId?: unknown }).contactId ?? ''),
      company: workspace.name,
      locale: workspace.locale ?? 'ru',
    }
  }

  app.get('/public/unsubscribe/:workspaceId/:token', async (c) => {
    const found = await unsubscribe(c.req.param('workspaceId'), c.req.param('token'))
    const done = Boolean(await found.repo.getWorkspaceDocument(OPTOUT_COLLECTION, found.contactId))
    return c.json({ company: found.company, locale: found.locale, unsubscribed: done })
  })

  // A POST, so mail scanners that open every link never unsubscribe anyone.
  app.post('/public/unsubscribe/:workspaceId/:token', async (c) => {
    const found = await unsubscribe(c.req.param('workspaceId'), c.req.param('token'))
    if (found.contactId)
      await optOutContact(found.repo, found.contactId, 'email', now().toISOString())
    return c.json({ company: found.company, locale: found.locale, unsubscribed: true })
  })
}
