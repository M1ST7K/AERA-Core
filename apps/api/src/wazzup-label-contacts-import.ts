import { WAZZUP_LABEL_CONTACTS_URL } from './wazzup-label-first-read'

/**
 * Bounded read-only Wazzup Label contacts snapshot. Official contacts are
 * *contacts already transferred to Wazzup*, not the historical WhatsApp
 * conversation archive. Message imports are a separate messages_dump/webhook
 * capability and MUST NOT be claimed by this reader.
 *
 * https://wazzup24.ru/help/api/contacts/
 * https://wazzup24.ru/help/api/messages/
 */
const PAGE_SIZE = 100
const MAX_PAGES = 20
const MAX_BODY_BYTES = 512 * 1024
const MAX_CONTACTS = PAGE_SIZE * MAX_PAGES
const BASE = new URL(WAZZUP_LABEL_CONTACTS_URL).origin
const AUTH_TOKEN = /^[\x21-\x7e]{1,4096}$/
const CHAT_TYPES = new Set([
  'whatsapp',
  'whatsgroup',
  'telegram',
  'telegroup',
  'viber',
  'instagram',
  'vk',
  'avito',
  'max',
  'maxgroup',
  'cian',
])

export type WazzupContact = Readonly<{
  id: string
  name: string
  responsibleUserId: string
  contactData: readonly Readonly<{
    chatType: string
    chatId: string
  }>[]
  uri: string
}>

export class WazzupContactImportError extends Error {
  constructor() {
    super('WAZZUP_CONTACT_IMPORT_FAILED')
    this.name = 'WazzupContactImportError'
  }
}

function fail(): never {
  throw new WazzupContactImportError()
}

function obj(value: unknown): Readonly<Record<string, unknown>> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null
}

function bounded(value: unknown, maximum: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum) return false
  return !Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
}

function parseContact(input: unknown): WazzupContact {
  const item = obj(input)
  if (!item) return fail()
  const id = item['id']
  const name = item['name']
  const responsible = item['responsible_user_id']
  const contactData = item['contact_data']
  const uri = item['uri']
  if (
    !bounded(id, 256) ||
    !bounded(name, 512) ||
    !bounded(responsible, 256) ||
    !bounded(uri, 1024) ||
    !Array.isArray(contactData) ||
    contactData.length > 20
  )
    return fail()
  const chats = contactData.map((raw) => {
    const c = obj(raw)
    if (!c || !CHAT_TYPES.has(String(c['chat_type'])) || !bounded(c['chat_id'], 512)) return fail()
    return { chatType: c['chat_type'] as string, chatId: c['chat_id'] as string }
  })
  return { id, name, responsibleUserId: responsible, uri, contactData: chats }
}

export type WazzupContactsFetch = typeof fetch

async function boundedJson(response: Response): Promise<unknown> {
  if (
    response.status !== 200 ||
    !/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')
  )
    return fail()
  const size = response.headers.get('content-length')
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > MAX_BODY_BYTES)) return fail()
  if (!response.body) return fail()
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_BODY_BYTES) return fail()
      chunks.push(Buffer.from(value))
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  try {
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as unknown
  } catch {
    return fail()
  }
}

/**
 * No caller supplies a URL, page pointer or host. Refuse partial snapshots:
 * a full page at MAX_PAGES could mean there are more unimported records.
 */
export async function readWazzupLabelContacts(
  token: string,
  fetcher: WazzupContactsFetch = fetch,
): Promise<readonly WazzupContact[]> {
  if (!AUTH_TOKEN.test(token)) return fail()
  const all: WazzupContact[] = []
  const ids = new Set<string>()
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL('/v2/contacts', BASE)
    url.searchParams.set('offset', String(page * PAGE_SIZE))
    url.searchParams.set('limit', String(PAGE_SIZE))
    // Do not accept provider URL or Location. Redirect must fail.
    let response: Response
    try {
      response = await fetcher(url.toString(), {
        method: 'GET',
        headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      return fail()
    }
    let payload: unknown
    try {
      payload = await boundedJson(response)
    } catch {
      return fail()
    }
    const rows = obj(payload)?.['data']
    if (!Array.isArray(rows) || rows.length > PAGE_SIZE) return fail()
    for (const raw of rows) {
      const contact = parseContact(raw)
      if (ids.has(contact.id)) return fail()
      ids.add(contact.id)
      all.push(contact)
    }
    if (rows.length < PAGE_SIZE) return all
    if (all.length >= MAX_CONTACTS) return fail()
  }
  return fail()
}
