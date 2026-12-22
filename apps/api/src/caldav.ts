import { lookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { isPublicWebhookIp } from './automation-webhook'

/**
 * A small CalDAV client for two-way calendar sync with Apple iCloud, Яндекс Календарь and any
 * other CalDAV server. Public HTTPS hosts only, DNS pinned per request, Basic auth with an
 * app-specific password, small bodies and short timeouts.
 */

export type DavResponse = { status: number; headers: Record<string, string>; body: string }
export type DavRequester = (input: {
  method: string
  url: string
  headers: Record<string, string>
  body?: string
}) => Promise<DavResponse>

export type CalDavErrorCode =
  'URL' | 'BLOCKED' | 'AUTH' | 'NOT_FOUND' | 'NO_CALENDAR' | 'HTTP' | 'TOO_LARGE' | 'NETWORK'

export class CalDavError extends Error {
  constructor(readonly code: CalDavErrorCode) {
    super(`CALDAV_${code}`)
  }
}

/** Where each service keeps CalDAV; «other» brings its own address. */
export const CALDAV_SERVERS = {
  apple: 'https://caldav.icloud.com/',
  yandex: 'https://caldav.yandex.ru/',
} as const

const MAX_BYTES = 4 * 1024 * 1024
const MAX_REDIRECTS = 3

export function normalizeDavUrl(raw: string, base?: string): string | null {
  const value = raw.trim()
  if (!value || value.length > 2000) return null
  try {
    const url = base ? new URL(value, base) : new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash)
      return null
    return url.toString()
  } catch {
    return null
  }
}

type Resolve = (host: string) => Promise<Array<{ address: string; family: number }>>

export function createDavRequester(
  deps: { resolve?: Resolve; request?: typeof httpsRequest } = {},
): DavRequester {
  const resolve: Resolve = deps.resolve ?? ((host) => lookup(host, { all: true, verbatim: true }))
  const request = deps.request ?? httpsRequest
  return async (input) => {
    const target = new URL(input.url)
    if (target.protocol !== 'https:') throw new CalDavError('URL')
    const host = target.hostname.replace(/^\[|\]$/g, '')
    const family = isIP(host)
    const addresses = family ? [{ address: host, family }] : await resolve(host).catch(() => [])
    if (
      addresses.length === 0 ||
      addresses.some(
        (entry) => !isPublicWebhookIp(entry.address) || isIP(entry.address) !== entry.family,
      )
    )
      throw new CalDavError('BLOCKED')
    const pinned = addresses[0]!
    return new Promise((resolvePromise, reject) => {
      const outgoing = request(
        target,
        {
          method: input.method,
          agent: false,
          rejectUnauthorized: true,
          servername: family ? undefined : host,
          headers: { 'user-agent': 'AeraCalendar/1.0', ...input.headers },
          signal: AbortSignal.timeout(20_000),
          lookup: (_hostname, _options, callback) => callback(null, pinned.address, pinned.family),
        },
        (response) => {
          const chunks: Buffer[] = []
          let size = 0
          response.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > MAX_BYTES) {
              response.destroy()
              reject(new CalDavError('TOO_LARGE'))
              return
            }
            chunks.push(chunk)
          })
          response.on('end', () => {
            const headers: Record<string, string> = {}
            for (const [key, value] of Object.entries(response.headers))
              if (typeof value === 'string') headers[key.toLowerCase()] = value
            resolvePromise({
              status: response.statusCode ?? 0,
              headers,
              body: Buffer.concat(chunks).toString('utf8'),
            })
          })
          response.on('error', () => reject(new CalDavError('NETWORK')))
        },
      )
      outgoing.on('error', (error) =>
        reject(error instanceof CalDavError ? error : new CalDavError('NETWORK')),
      )
      outgoing.end(input.body)
    })
  }
}

// ---- A tolerant multistatus reader: any namespace prefix, CDATA and entities. ----

const decode = (value: string) =>
  value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')

const element = (xml: string, name: string): string | null => {
  const match = new RegExp(
    `<(?:[A-Za-z][\\w.-]*:)?${name}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</(?:[A-Za-z][\\w.-]*:)?${name}\\s*>)`,
    'i',
  ).exec(xml)
  return match ? (match[1] ?? '') : null
}

const responses = (xml: string): string[] =>
  xml
    .split(/<(?:[A-Za-z][\w.-]*:)?response(?:\s[^>]*)?>/i)
    .slice(1)
    .map((part) => part.split(/<\/(?:[A-Za-z][\w.-]*:)?response\s*>/i)[0] ?? '')

const textOf = (xml: string, name: string) => {
  const value = element(xml, name)
  return value === null ? null : decode(value).trim()
}

/** Only the propstat blocks that answered 200. */
const okProps = (response: string) =>
  response
    .split(/<(?:[A-Za-z][\w.-]*:)?propstat(?:\s[^>]*)?>/i)
    .slice(1)
    .filter((block) => /HTTP\/\d(?:\.\d)?\s+200/i.test(textOf(block, 'status') ?? ''))
    .join('\n')

export type DavCalendar = { url: string; name: string }
export type DavItem = { url: string; etag: string | null; data: string }

const PROPFIND = (props: string) =>
  `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>${props}</d:prop></d:propfind>`

const stamp = (date: Date) =>
  date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')

export class CalDavClient {
  private readonly authorization: string

  constructor(
    private readonly send: DavRequester,
    credentials: { username: string; password: string },
  ) {
    this.authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`, 'utf8').toString('base64')}`
  }

  /** Allow same host or same registrable parent (e.g. caldav.icloud.com -> p42-caldav.icloud.com). */
  private sameSite(baseUrl: string, targetUrl: string): boolean {
    const a = new URL(baseUrl).hostname.toLowerCase()
    const b = new URL(targetUrl).hostname.toLowerCase()
    if (a === b) return true
    const root = (h: string) => h.split('.').slice(-2).join('.')
    return root(a) === root(b) && a.split('.').length >= 2 && b.split('.').length >= 2
  }

  /** One request; follows a few HTTPS redirects with the same method (iCloud moves accounts). */
  private async call(
    method: string,
    url: string,
    options: { depth?: '0' | '1'; body?: string; headers?: Record<string, string> } = {},
  ): Promise<DavResponse & { url: string }> {
    let current = url
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await this.send({
        method,
        url: current,
        headers: {
          authorization: this.authorization,
          ...(options.body ? { 'content-type': 'application/xml; charset=utf-8' } : {}),
          ...(options.depth ? { depth: options.depth } : {}),
          ...options.headers,
        },
        ...(options.body ? { body: options.body } : {}),
      })
      if (response.status >= 300 && response.status < 400 && response.headers['location']) {
        const next = normalizeDavUrl(response.headers['location'], current)
        if (!next || !this.sameSite(url, next)) throw new CalDavError('BLOCKED')
        current = next
        continue
      }
      if (response.status === 401 || response.status === 403) throw new CalDavError('AUTH')
      if (response.status === 404) throw new CalDavError('NOT_FOUND')
      return { ...response, url: current }
    }
    throw new CalDavError('HTTP')
  }

  private async propfind(url: string, depth: '0' | '1', props: string) {
    const response = await this.call('PROPFIND', url, { depth, body: PROPFIND(props) })
    if (response.status !== 207) throw new CalDavError('HTTP')
    return response
  }

  /** The calendars that hold events, found from the server's address or a calendar's own. */
  async discover(base: string): Promise<DavCalendar[]> {
    const start = await this.propfind(
      base,
      '0',
      '<d:current-user-principal/><d:resourcetype/><d:displayname/><c:supported-calendar-component-set/>',
    )
    const first = okProps(responses(start.body)[0] ?? '')
    // The address may already be one calendar.
    if (/<(?:[\w.-]+:)?calendar[\s/>]/i.test(element(first, 'resourcetype') ?? ''))
      return [{ url: start.url, name: textOf(first, 'displayname') || 'Календарь' }]
    const principalHref = textOf(element(first, 'current-user-principal') ?? '', 'href')
    if (!principalHref) throw new CalDavError('NO_CALENDAR')
    const principalUrl = normalizeDavUrl(principalHref, start.url)
    if (!principalUrl || !this.sameSite(start.url, principalUrl)) throw new CalDavError('BLOCKED')
    const principal = await this.propfind(principalUrl, '0', '<c:calendar-home-set/>')
    const homeHref = textOf(
      element(okProps(responses(principal.body)[0] ?? ''), 'calendar-home-set') ?? '',
      'href',
    )
    const homeUrl = homeHref ? normalizeDavUrl(homeHref, principal.url) : null
    if (!homeUrl || !this.sameSite(start.url, homeUrl)) throw new CalDavError('BLOCKED')
    const home = await this.propfind(
      homeUrl,
      '1',
      '<d:resourcetype/><d:displayname/><c:supported-calendar-component-set/><d:current-user-privilege-set/>',
    )
    const calendars: DavCalendar[] = []
    for (const response of responses(home.body)) {
      const props = okProps(response)
      if (!/<(?:[\w.-]+:)?calendar[\s/>]/i.test(element(props, 'resourcetype') ?? '')) continue
      const components = element(props, 'supported-calendar-component-set')
      if (
        components !== null &&
        components.trim() &&
        !/name\s*=\s*["']VEVENT["']/i.test(components)
      )
        continue
      const privileges = element(props, 'current-user-privilege-set')
      if (
        privileges !== null &&
        privileges.trim() &&
        !/<(?:[\w.-]+:)?(write|write-content|all)[\s/>]/i.test(privileges)
      )
        continue
      const href = textOf(response, 'href')
      const url = href ? normalizeDavUrl(href, home.url) : null
      if (url) calendars.push({ url, name: textOf(props, 'displayname') || 'Календарь' })
    }
    if (calendars.length === 0) throw new CalDavError('NO_CALENDAR')
    return calendars.slice(0, 50)
  }

  /** Events that overlap [from, to), each with its address, ETag and iCalendar text. */
  async events(calendarUrl: string, from: Date, to: Date): Promise<DavItem[]> {
    const body =
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' +
      '<d:prop><d:getetag/><c:calendar-data/></d:prop>' +
      '<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">' +
      `<c:time-range start="${stamp(from)}" end="${stamp(to)}"/>` +
      '</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>'
    const response = await this.call('REPORT', calendarUrl, { depth: '1', body })
    if (response.status !== 207) throw new CalDavError('HTTP')
    const items: DavItem[] = []
    for (const part of responses(response.body)) {
      const props = okProps(part)
      const data = textOf(props, 'calendar-data')
      const href = textOf(part, 'href')
      const url = href ? normalizeDavUrl(href, response.url) : null
      if (!data || !url) continue
      items.push({ url, etag: textOf(props, 'getetag'), data })
    }
    return items
  }

  /** Writes one event; returns its new ETag when the server tells it. */
  async put(url: string, ics: string): Promise<string | null> {
    const response = await this.call('PUT', url, {
      body: ics,
      headers: { 'content-type': 'text/calendar; charset=utf-8' },
    })
    if (response.status < 200 || response.status >= 300) throw new CalDavError('HTTP')
    return response.headers['etag'] ?? null
  }

  async remove(url: string): Promise<void> {
    try {
      const response = await this.call('DELETE', url)
      if (response.status >= 300 && response.status !== 410) throw new CalDavError('HTTP')
    } catch (error) {
      // Already gone is what we wanted.
      if (!(error instanceof CalDavError && error.code === 'NOT_FOUND')) throw error
    }
  }
}
