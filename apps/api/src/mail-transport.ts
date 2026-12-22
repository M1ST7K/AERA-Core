import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { classifyAddress } from '@aera/connector-rest'
import { ImapFlow } from 'imapflow'
import { simpleParser } from 'mailparser'
import { base64Lines, headerValue, mailbox, sendSmtpDelivery } from './email'

/**
 * IMAP/SMTP for a manager's own mailbox. Only implicit TLS (993/465) to public addresses; the IMAP
 * socket is pinned to the address that passed the public-address check.
 */

export type MailServer = {
  address: string
  password: string
  imapHost: string
  imapPort: number
  smtpHost: string
  smtpPort: number
}

export type MailEnvelope = {
  folder: 'inbox' | 'sent'
  uid: number
  messageId: string
  from: { address: string; name: string | null } | null
  to: Array<{ address: string; name: string | null }>
  sentAt: string
}

export type MailFull = MailEnvelope & {
  inReplyTo: string | null
  subject: string
  body: string
  hasAttachments: boolean
}

export type MailCursors = Record<string, { validity: string; uid: number }>

export interface MailTransport {
  verify(server: MailServer): Promise<void>
  /**
   * New mail since the cursors (first run: the last `sinceDays`). `pick` sees envelopes only;
   * full messages are downloaded just for the envelopes it keeps.
   */
  fetch(
    server: MailServer,
    cursors: MailCursors,
    options: {
      sinceDays: number
      limit: number
      pick: (envelope: MailEnvelope) => Promise<boolean>
    },
  ): Promise<{ messages: MailFull[]; cursors: MailCursors }>
  send(server: MailServer, raw: { to: string; data: string }): Promise<void>
  appendSent(server: MailServer, data: string): Promise<void>
}

export class MailTransportError extends Error {
  constructor(readonly code: 'AUTH_FAILED' | 'HOST_REJECTED' | 'UNREACHABLE' | 'SEND_FAILED') {
    super(code)
  }
}

export const MAIL_PRESETS: ReadonlyArray<{
  domains: readonly string[]
  imap: string
  smtp: string
}> = [
  {
    domains: ['yandex.ru', 'ya.ru', 'yandex.com', 'yandex.by', 'yandex.kz'],
    imap: 'imap.yandex.ru',
    smtp: 'smtp.yandex.ru',
  },
  {
    domains: ['mail.ru', 'bk.ru', 'list.ru', 'inbox.ru', 'internet.ru'],
    imap: 'imap.mail.ru',
    smtp: 'smtp.mail.ru',
  },
  { domains: ['gmail.com', 'googlemail.com'], imap: 'imap.gmail.com', smtp: 'smtp.gmail.com' },
  {
    domains: ['rambler.ru', 'lenta.ru', 'autorambler.ru', 'ro.ru'],
    imap: 'imap.rambler.ru',
    smtp: 'smtp.rambler.ru',
  },
  {
    domains: ['outlook.com', 'hotmail.com', 'live.com'],
    imap: 'outlook.office365.com',
    smtp: 'smtp.office365.com',
  },
]

export function presetFor(address: string): { imap: string; smtp: string } | null {
  const domain = address.split('@')[1]?.toLowerCase() ?? ''
  const preset = MAIL_PRESETS.find((item) => item.domains.includes(domain))
  return preset ? { imap: preset.imap, smtp: preset.smtp } : null
}

const HOST = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i

export function validMailHost(host: string): boolean {
  return HOST.test(host) && !/\.(local|internal|lan|home|corp|localhost)$/i.test(host)
}

/** Resolve and refuse private, loopback and link-local targets (SSRF). */
export async function publicAddress(host: string): Promise<string> {
  if (!validMailHost(host)) throw new MailTransportError('HOST_REJECTED')
  let addresses: Array<{ address: string }>
  try {
    addresses = await lookup(host, { all: true })
  } catch {
    throw new MailTransportError('UNREACHABLE')
  }
  if (!addresses.length || addresses.some((item) => classifyAddress(item.address) !== 'public'))
    throw new MailTransportError('HOST_REJECTED')
  return addresses[0]!.address
}

/** RFC 5322 text/plain message with threading headers. */
export function buildMail(input: {
  from: string
  fromName: string | null
  to: string
  subject: string
  text: string
  inReplyTo: string | null
  domain: string
  /** With a tracking pixel the letter goes out as text plus a plain HTML copy carrying it. */
  pixelUrl?: string | null
}): { messageId: string; data: string } {
  const from = mailbox(input.from, 'from')
  const to = mailbox(input.to, 'recipient')
  const name = input.fromName ? headerValue(input.fromName, 'name').replace(/["\\]/g, '') : null
  const subject = headerValue(input.subject || '(без темы)', 'subject')
  const messageId = `<${randomUUID()}@${input.domain}>`
  const reply =
    input.inReplyTo && /^<[^<>\s]{3,250}>$/.test(input.inReplyTo) ? input.inReplyTo : null
  const lines = [
    `From: ${name ? `=?UTF-8?B?${Buffer.from(name, 'utf8').toString('base64')}?= <${from}>` : from}`,
    `To: ${to}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    ...(reply ? [`In-Reply-To: ${reply}`, `References: ${reply}`] : []),
    `Subject: =?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`,
    'MIME-Version: 1.0',
  ]
  const pixel =
    input.pixelUrl && /^https:\/\/[^\s"<>]+$/.test(input.pixelUrl) ? input.pixelUrl : null
  if (!pixel) {
    lines.push(
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      base64Lines(input.text),
    )
    return { messageId, data: lines.join('\r\n') }
  }
  const boundary = `aera-${randomUUID()}`
  lines.push(
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(input.text),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(htmlLetter(input.text, pixel)),
    `--${boundary}--`,
    '',
  )
  return { messageId, data: lines.join('\r\n') }
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)

/** The plain text as simple HTML, plus a 1×1 image whose download marks the letter opened. */
export function htmlLetter(text: string, pixelUrl: string) {
  const body = escapeHtml(text).replace(/\r?\n/g, '<br>\n')
  return `<!doctype html><html><body><div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${body}</div><img src="${escapeHtml(pixelUrl)}" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px"></body></html>`
}

const iso = (value: unknown, fallback: string) =>
  value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : fallback

const addressList = (value: unknown): Array<{ address: string; name: string | null }> =>
  (Array.isArray(value) ? value : []).flatMap((item: { address?: unknown; name?: unknown }) =>
    typeof item?.address === 'string' && item.address.includes('@')
      ? [
          {
            address: item.address.toLowerCase().slice(0, 254),
            name: typeof item.name === 'string' && item.name ? item.name.slice(0, 200) : null,
          },
        ]
      : [],
  )

export class ImapMailTransport implements MailTransport {
  private async client(server: MailServer): Promise<ImapFlow> {
    const ip = await publicAddress(server.imapHost)
    const client = new ImapFlow({
      host: ip,
      servername: server.imapHost,
      port: server.imapPort,
      secure: true,
      auth: { user: server.address, pass: server.password },
      logger: false,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
    })
    client.on('error', () => {
      // Socket errors surface through the pending command; a stray event must not crash the API.
    })
    try {
      await client.connect()
    } catch (error) {
      const auth = (error as { authenticationFailed?: boolean }).authenticationFailed === true
      throw new MailTransportError(auth ? 'AUTH_FAILED' : 'UNREACHABLE')
    }
    return client
  }

  async verify(server: MailServer): Promise<void> {
    const client = await this.client(server)
    await client.logout().catch(() => undefined)
  }

  async fetch(
    server: MailServer,
    cursors: MailCursors,
    options: {
      sinceDays: number
      limit: number
      pick: (envelope: MailEnvelope) => Promise<boolean>
    },
  ): Promise<{ messages: MailFull[]; cursors: MailCursors }> {
    const client = await this.client(server)
    const next: MailCursors = { ...cursors }
    const messages: MailFull[] = []
    try {
      const folders = await client.list()
      const sent = folders.find((item) => item.specialUse === '\\Sent')?.path
      const targets: Array<{ key: 'inbox' | 'sent'; path: string }> = [
        { key: 'inbox', path: 'INBOX' },
        ...(sent ? [{ key: 'sent' as const, path: sent }] : []),
      ]
      for (const target of targets) {
        const lock = await client.getMailboxLock(target.path)
        try {
          const state = client.mailbox
          if (!state) continue
          const validity = String(state.uidValidity)
          const cursor = cursors[target.key]
          let uids: number[]
          if (cursor && cursor.validity === validity) {
            const found = await client.search({ uid: `${cursor.uid + 1}:*` }, { uid: true })
            uids = (found || []).filter((uid) => uid > cursor.uid)
          } else {
            const since = new Date(Date.now() - options.sinceDays * 86_400_000)
            uids = (await client.search({ since }, { uid: true })) || []
          }
          uids = uids.sort((a, b) => a - b).slice(-options.limit)
          const top = uids.length
            ? uids[uids.length - 1]!
            : cursor?.validity === validity
              ? cursor.uid
              : 0
          next[target.key] = {
            validity,
            uid: Math.max(top, cursor?.validity === validity ? cursor.uid : 0),
          }
          if (!uids.length) continue
          const seen: MailEnvelope[] = []
          for await (const item of client.fetch(
            uids.join(','),
            { uid: true, envelope: true },
            { uid: true },
          )) {
            const envelope = item.envelope
            if (!envelope?.messageId) continue
            const candidate: MailEnvelope = {
              folder: target.key,
              uid: item.uid,
              messageId: envelope.messageId.slice(0, 300),
              from: addressList(envelope.from)[0] ?? null,
              to: [...addressList(envelope.to), ...addressList(envelope.cc)].slice(0, 20),
              sentAt: iso(envelope.date, new Date().toISOString()),
            }
            seen.push(candidate)
          }
          const keep: MailEnvelope[] = []
          for (const candidate of seen) if (await options.pick(candidate)) keep.push(candidate)
          for (const candidate of keep) {
            const full = await client.fetchOne(
              String(candidate.uid),
              { source: true },
              { uid: true },
            )
            if (!full || !full.source) continue
            const parsed = await simpleParser(full.source, {
              skipHtmlToText: false,
              skipImageLinks: true,
            })
            messages.push({
              ...candidate,
              inReplyTo:
                typeof parsed.inReplyTo === 'string' ? parsed.inReplyTo.slice(0, 300) : null,
              subject: (parsed.subject ?? '').slice(0, 500),
              body: (parsed.text ?? '').slice(0, 20_000),
              hasAttachments: (parsed.attachments ?? []).length > 0,
            })
          }
        } finally {
          lock.release()
        }
      }
    } finally {
      await client.logout().catch(() => undefined)
    }
    return { messages, cursors: next }
  }

  async send(server: MailServer, raw: { to: string; data: string }): Promise<void> {
    const resolvedIp = await publicAddress(server.smtpHost)
    try {
      await sendSmtpDelivery({
        host: server.smtpHost,
        resolvedIp,
        port: server.smtpPort,
        username: server.address,
        password: server.password,
        envelopeFrom: server.address,
        recipient: raw.to,
        data: raw.data,
        timeoutMs: 20_000,
      })
    } catch {
      throw new MailTransportError('SEND_FAILED')
    }
  }

  async appendSent(server: MailServer, data: string): Promise<void> {
    const client = await this.client(server)
    try {
      const sent = (await client.list()).find((item) => item.specialUse === '\\Sent')?.path
      if (sent) await client.append(sent, data, ['\\Seen'])
    } finally {
      await client.logout().catch(() => undefined)
    }
  }
}
