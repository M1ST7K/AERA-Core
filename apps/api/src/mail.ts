import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { MailAccount, MailMessage, MailStore, MailTemplate } from '@aera/db'
import { workspaceRoleHasPermission, type CrmRecord, type WorkspacePermission } from '@aera/domain'
import type { CredentialVault } from '@aera/integration-runtime'
import type { Context, Hono } from 'hono'
import type { CrmService } from './crm-service'
import { bearer, HttpError, jsonObject, type Env } from './http'
import {
  buildMail,
  ImapMailTransport,
  MailTransportError,
  presetFor,
  validMailHost,
  type MailEnvelope,
  type MailServer,
  type MailTransport,
} from './mail-transport'
import { renderMergeFields } from './sequences'
import type { TeamTenantStore } from './team'

/**
 * Manager mailboxes (amoCRM/Pipedrive-style): each user connects their own mailbox with an app
 * password; mail exchanged with CRM contacts shows on the contact and deal, and replies go out
 * from the manager's own address. Mail with people who are not in the CRM is never stored.
 */

export type MailDeps = {
  auth: AuthService
  store: TeamTenantStore
  mail: MailStore
  vault: CredentialVault
  crm?: CrmService
  transport?: MailTransport
  now?: () => Date
  log?: (message: string, fields: Record<string, unknown>) => void
  /** Public API origin (https://api.…); open tracking is offered only when it is known. */
  publicBaseUrl?: string
}

const EMAIL = /^[^\s@<>()",;:\\[\]]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}$/i
const FIRST_SYNC_DAYS = 30
const SYNC_LIMIT = 300
/** Robots, bounces and newsletters are not new clients; their letters are never downloaded. */
const AUTOMATED =
  /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?|notify|news(letter)?|robot|auto(mailer)?|daemon|alerts?|marketing|promo|digest|support-noreply)([+._-]|@)/i
export const isAutomatedSender = (address: string) => AUTOMATED.test(address)
const MAX_ACCOUNTS_PER_USER = 3
const MAX_TEMPLATES = 100
const TOKEN = /^[A-Za-z0-9_-]{20,64}$/
/** The smallest transparent GIF, served for every pixel request whatever the token. */
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')

const invalid = (fields: Record<string, string>) =>
  new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', fields)

const accountDto = (account: MailAccount, userId: string) => ({
  id: account.id,
  address: account.address,
  displayName: account.displayName,
  mine: account.userId === userId,
  status: account.status,
  collectUnsorted: account.collectUnsorted,
  lastError: account.lastError,
  lastSyncAt: account.lastSyncAt,
})

const messageDto = (message: MailMessage) => ({
  id: message.id,
  accountId: message.accountId,
  messageId: message.messageId,
  direction: message.direction,
  fromAddress: message.fromAddress,
  fromName: message.fromName,
  to: message.to,
  subject: message.subject,
  body: message.body,
  hasAttachments: message.hasAttachments,
  contactId: message.contactId,
  dealId: message.dealId,
  status: message.status,
  sentAt: message.sentAt,
  tracked: Boolean(message.trackToken),
  openedAt: message.openedAt ?? null,
  openCount: message.openCount ?? 0,
})

const templateDto = (template: MailTemplate) => ({
  id: template.id,
  name: template.name,
  subject: template.subject,
  body: template.body,
  updatedAt: template.updatedAt,
})

export function registerMailRoutes(app: Hono<Env>, deps: MailDeps) {
  const now = deps.now ?? (() => new Date())
  const transport = deps.transport ?? new ImapMailTransport()
  const log = deps.log ?? ((message, fields) => console.warn(message, fields))
  const running = new Set<string>()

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
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return {
      workspaceId,
      userId,
      manager: workspaceRoleHasPermission(membership.role, 'crm.settings'),
    }
  }

  const server = (account: MailAccount): MailServer => ({
    address: account.address,
    password: deps.vault.unseal(account.credential)['password'] ?? '',
    imapHost: account.imapHost,
    imapPort: account.imapPort,
    smtpHost: account.smtpHost,
    smtpPort: account.smtpPort,
  })

  const trackingBase = (() => {
    const value = deps.publicBaseUrl?.trim().replace(/\/+$/, '')
    return value && /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(value) ? value : null
  })()

  /** `{{first_name}}`, `{{company}}`, `{{deal}}`, `{{manager}}` for a letter to a CRM contact. */
  const mergeValues = async (
    workspaceId: string,
    contactId: string | null,
    dealId: string | null,
    account: MailAccount,
  ): Promise<Record<string, string | null>> => {
    const record = async (type: 'contact' | 'company' | 'deal', id: string | null) => {
      if (!id || !deps.crm) return null
      const found = await deps.crm.store.getRecord(workspaceId, type, id)
      return found && !found.deletedAt ? found : null
    }
    const contact = await record('contact', contactId)
    const person = contact?.objectType === 'contact' ? contact : null
    const company = await record('company', person?.primaryCompanyId ?? null)
    const deal = await record('deal', dealId)
    return {
      first_name: person?.firstName ?? null,
      last_name: person?.lastName ?? null,
      name: person ? [person.firstName, person.lastName].filter(Boolean).join(' ') : null,
      company: company?.objectType === 'company' ? company.name : null,
      deal: deal?.objectType === 'deal' ? deal.name : null,
      manager: account.displayName ?? null,
    }
  }

  // --- CRM matching -------------------------------------------------------------------------

  const contactByEmail = async (workspaceId: string, email: string): Promise<CrmRecord | null> => {
    if (!deps.crm) return null
    const { items } = await deps.crm.store.listRecords(workspaceId, 'contact', {
      q: email,
      sort: 'updatedAt',
      direction: 'desc',
      limit: 20,
    })
    return (
      items.find(
        (record) => record.objectType === 'contact' && record.email?.toLowerCase() === email,
      ) ?? null
    )
  }

  const openDealFor = async (workspaceId: string, contactId: string): Promise<string | null> => {
    if (!deps.crm) return null
    const pipelines = await deps.crm.listPipelines(workspaceId)
    const open = new Set(
      pipelines.flatMap((p) => p.stages.filter((s) => s.kind === 'open').map((s) => s.id)),
    )
    const { items } = await deps.crm.store.listRecords(workspaceId, 'deal', {
      associatedWith: { type: 'contact', id: contactId },
      sort: 'updatedAt',
      direction: 'desc',
      limit: 20,
    })
    const deal = items.find((record) => record.objectType === 'deal' && open.has(record.stageId))
    return deal?.id ?? null
  }

  // --- Sync ---------------------------------------------------------------------------------

  const sync = async (account: MailAccount): Promise<number> => {
    if (running.has(account.id)) return 0
    running.add(account.id)
    try {
      const own = account.address.toLowerCase()
      const contacts = new Map<string, CrmRecord | null>()
      // Letters from strangers land in «Неразобранное», unless the sender was ignored before.
      const dismissed = await deps.mail.listDismissed(account.workspaceId)
      const stranger = (envelope: MailEnvelope) => {
        const address = envelope.folder === 'inbox' ? envelope.from?.address : undefined
        return Boolean(
          account.collectUnsorted &&
          address &&
          address !== own &&
          !isAutomatedSender(address) &&
          !dismissed.has(`email:${address}`),
        )
      }
      const counterpart = (envelope: MailEnvelope) =>
        envelope.folder === 'inbox'
          ? envelope.from && envelope.from.address !== own
            ? [envelope.from.address]
            : []
          : envelope.to.map((item) => item.address).filter((address) => address !== own)
      // Envelopes are matched before any body is downloaded; one search per distinct address.
      const known = async (addresses: string[]) => {
        for (const address of addresses)
          if (!contacts.has(address))
            contacts.set(address, await contactByEmail(account.workspaceId, address))
      }
      const result = await transport.fetch(server(account), account.cursors, {
        sinceDays: FIRST_SYNC_DAYS,
        limit: SYNC_LIMIT,
        pick: async (envelope) => {
          const addresses = counterpart(envelope)
          await known(addresses)
          return addresses.some((address) => Boolean(contacts.get(address))) || stranger(envelope)
        },
      })
      let stored = 0
      for (const message of result.messages) {
        const contact = counterpart(message)
          .map((address) => contacts.get(address))
          .find((item): item is CrmRecord => Boolean(item))
        if (!contact && !stranger(message)) continue
        const at = now().toISOString()
        const inserted = await deps.mail.insertMessage({
          id: `mlm_${randomUUID()}`,
          workspaceId: account.workspaceId,
          accountId: account.id,
          messageId: message.messageId,
          inReplyTo: message.inReplyTo,
          direction: message.folder === 'inbox' ? 'in' : 'out',
          fromAddress: message.from?.address ?? '',
          fromName: message.from?.name ?? null,
          to: message.to,
          subject: message.subject,
          body: message.body,
          hasAttachments: message.hasAttachments,
          contactId: contact?.id ?? null,
          dealId: contact ? await openDealFor(account.workspaceId, contact.id) : null,
          authorUserId: message.folder === 'sent' ? account.userId : null,
          status: message.folder === 'inbox' ? 'received' : 'sent',
          error: null,
          sentAt: message.sentAt,
          createdAt: at,
        })
        if (inserted) stored += 1
      }
      await deps.mail.updateAccount(account.workspaceId, account.id, {
        cursors: result.cursors,
        status: 'active',
        lastError: null,
        lastSyncAt: now().toISOString(),
        updatedAt: now().toISOString(),
      })
      return stored
    } catch (error) {
      const code = error instanceof MailTransportError ? error.code : 'SYNC_FAILED'
      await deps.mail.updateAccount(account.workspaceId, account.id, {
        status: 'error',
        lastError: code,
        updatedAt: now().toISOString(),
      })
      log('mail.sync_failed', { accountId: account.id, code })
      return 0
    } finally {
      running.delete(account.id)
    }
  }

  const syncAll = async () => {
    for (const account of await deps.mail.listAllAccounts()) await sync(account)
  }

  // --- Routes -------------------------------------------------------------------------------

  const base = '/workspaces/:workspaceId/mail'

  app.get(`${base}/accounts`, async (c) => {
    const { workspaceId, userId, manager } = await access(c, 'crm.read')
    const accounts = (await deps.mail.listAccounts(workspaceId)).filter(
      (item) => manager || item.userId === userId,
    )
    return c.json({ accounts: accounts.map((item) => accountDto(item, userId)) })
  })

  app.post(`${base}/accounts`, async (c) => {
    const { workspaceId, userId } = await access(c, 'crm.write')
    const body = await jsonObject(c)
    const address = typeof body['address'] === 'string' ? body['address'].trim().toLowerCase() : ''
    const password = typeof body['password'] === 'string' ? body['password'] : ''
    const displayName =
      typeof body['displayName'] === 'string' && body['displayName'].trim()
        ? body['displayName'].trim().slice(0, 120)
        : null
    const problems: Record<string, string> = {}
    if (!EMAIL.test(address)) problems['address'] = 'INVALID'
    if (!password || password.length > 256) problems['password'] = 'REQUIRED'
    const preset = EMAIL.test(address) ? presetFor(address) : null
    const imapHost =
      typeof body['imapHost'] === 'string' && body['imapHost'].trim()
        ? body['imapHost'].trim().toLowerCase()
        : (preset?.imap ?? '')
    const smtpHost =
      typeof body['smtpHost'] === 'string' && body['smtpHost'].trim()
        ? body['smtpHost'].trim().toLowerCase()
        : (preset?.smtp ?? '')
    if (!validMailHost(imapHost)) problems['imapHost'] = imapHost ? 'INVALID' : 'REQUIRED'
    if (!validMailHost(smtpHost)) problems['smtpHost'] = smtpHost ? 'INVALID' : 'REQUIRED'
    if (Object.keys(problems).length) throw invalid(problems)
    const mine = (await deps.mail.listAccounts(workspaceId)).filter(
      (item) => item.userId === userId,
    )
    if (mine.length >= MAX_ACCOUNTS_PER_USER)
      throw new HttpError(409, 'MAIL_ACCOUNT_LIMIT', 'errors.conflict')
    const candidate: MailServer = {
      address,
      password,
      imapHost,
      imapPort: 993,
      smtpHost,
      smtpPort: 465,
    }
    try {
      await transport.verify(candidate)
    } catch (error) {
      const code = error instanceof MailTransportError ? error.code : 'UNREACHABLE'
      throw new HttpError(400, `MAIL_${code}`, 'errors.validation', { password: code })
    }
    const at = now().toISOString()
    const id = `mla_${randomUUID()}`
    const account: MailAccount = {
      id,
      workspaceId,
      userId,
      address,
      displayName,
      imapHost,
      imapPort: 993,
      smtpHost,
      smtpPort: 465,
      credential: deps.vault.seal(
        { workspaceId, connectionId: id, providerKey: 'mail' },
        { password },
        at,
      ),
      status: 'active',
      collectUnsorted: body['collectUnsorted'] === true,
      lastError: null,
      lastSyncAt: null,
      cursors: {},
      createdAt: at,
      updatedAt: at,
    }
    if (!(await deps.mail.insertAccount(account)))
      throw new HttpError(409, 'MAIL_ACCOUNT_EXISTS', 'errors.conflict')
    void sync(account)
    return c.json({ account: accountDto(account, userId) }, 201)
  })

  /** The owner of a mailbox turns «Неразобранное» on or off for it. */
  app.patch(`${base}/accounts/:accountId`, async (c) => {
    const { workspaceId, userId } = await access(c, 'crm.write')
    const account = await deps.mail.getAccount(workspaceId, c.req.param('accountId'))
    if (!account || account.userId !== userId)
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const body = await jsonObject(c)
    if (typeof body['collectUnsorted'] !== 'boolean') throw invalid({ collectUnsorted: 'INVALID' })
    await deps.mail.updateAccount(workspaceId, account.id, {
      collectUnsorted: body['collectUnsorted'],
      updatedAt: now().toISOString(),
    })
    const fresh = await deps.mail.getAccount(workspaceId, account.id)
    return c.json({ account: fresh ? accountDto(fresh, userId) : null })
  })

  app.delete(`${base}/accounts/:accountId`, async (c) => {
    const { workspaceId, userId, manager } = await access(c, 'crm.write')
    const account = await deps.mail.getAccount(workspaceId, c.req.param('accountId'))
    if (!account || (!manager && account.userId !== userId))
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    await deps.mail.deleteAccount(workspaceId, account.id)
    return c.json({ ok: true })
  })

  app.post(`${base}/accounts/:accountId/sync`, async (c) => {
    const { workspaceId, userId } = await access(c, 'crm.write')
    const account = await deps.mail.getAccount(workspaceId, c.req.param('accountId'))
    if (!account || account.userId !== userId)
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const stored = await sync(account)
    const fresh = await deps.mail.getAccount(workspaceId, account.id)
    return c.json({ stored, account: fresh ? accountDto(fresh, userId) : null })
  })

  app.get(`${base}/messages`, async (c) => {
    const { workspaceId } = await access(c, 'crm.read')
    const contactId = c.req.query('contactId')?.trim() || undefined
    const dealId = c.req.query('dealId')?.trim() || undefined
    if (!contactId && !dealId) throw invalid({ contactId: 'REQUIRED' })
    const messages = await deps.mail.listMessages(workspaceId, {
      ...(contactId ? { contactId } : {}),
      ...(dealId ? { dealId } : {}),
      limit: 100,
    })
    return c.json({ messages: messages.map(messageDto) })
  })

  /**
   * Sends one email from a user's own mailbox and files it on the contact and deal. Shared by
   * the «Написать письмо» route and by sequences («Цепочки»).
   */
  const send = async (
    workspaceId: string,
    userId: string,
    body: Record<string, unknown>,
  ): Promise<MailMessage> => {
    const to = typeof body['to'] === 'string' ? body['to'].trim().toLowerCase() : ''
    let subject = typeof body['subject'] === 'string' ? body['subject'].trim() : ''
    let text = typeof body['text'] === 'string' ? body['text'] : ''
    const problems: Record<string, string> = {}
    if (!EMAIL.test(to)) problems['to'] = 'INVALID'
    if (subject.length > 300 || /[\r\n]/.test(subject)) problems['subject'] = 'INVALID'
    if (!text.trim() || text.length > 50_000) problems['text'] = 'REQUIRED'
    if (Object.keys(problems).length) throw invalid(problems)
    const mine = (await deps.mail.listAccounts(workspaceId)).filter(
      (item) => item.userId === userId,
    )
    const requested = typeof body['accountId'] === 'string' ? body['accountId'] : null
    const account = requested ? mine.find((item) => item.id === requested) : mine[0]
    if (!account) throw new HttpError(409, 'MAIL_ACCOUNT_REQUIRED', 'errors.conflict')
    let contactId = typeof body['contactId'] === 'string' ? body['contactId'] : null
    let dealId = typeof body['dealId'] === 'string' ? body['dealId'] : null
    if (deps.crm) {
      for (const [field, type] of [
        ['contactId', 'contact'],
        ['dealId', 'deal'],
      ] as const) {
        const value = field === 'contactId' ? contactId : dealId
        if (!value) continue
        const found = await deps.crm.store.getRecord(workspaceId, type, value)
        if (!found || found.deletedAt) throw invalid({ [field]: 'NOT_FOUND' })
      }
      contactId ??= (await contactByEmail(workspaceId, to))?.id ?? null
      if (contactId && !dealId) dealId = await openDealFor(workspaceId, contactId)
    }
    const inReplyTo = typeof body['inReplyTo'] === 'string' ? body['inReplyTo'] : null
    if (`${subject}${text}`.includes('{{')) {
      const values = await mergeValues(workspaceId, contactId, dealId, account)
      subject = renderMergeFields(subject, values)
      text = renderMergeFields(text, values)
    }
    const trackToken =
      body['track'] === true && trackingBase ? randomUUID().replace(/-/g, '') : null
    const mail = buildMail({
      from: account.address,
      fromName: account.displayName,
      to,
      subject,
      text,
      inReplyTo,
      domain: account.address.split('@')[1] ?? 'aera.local',
      pixelUrl: trackToken ? `${trackingBase}/v1/mail/o/${trackToken}.gif` : null,
    })
    const at = now().toISOString()
    let status: MailMessage['status'] = 'sent'
    let error: string | null = null
    try {
      await transport.send(server(account), { to, data: mail.data })
    } catch (failure) {
      status = 'failed'
      error = failure instanceof MailTransportError ? failure.code : 'SEND_FAILED'
    }
    const message: MailMessage = {
      id: `mlm_${randomUUID()}`,
      workspaceId,
      accountId: account.id,
      messageId: mail.messageId,
      inReplyTo: inReplyTo && /^<[^<>\s]{3,250}>$/.test(inReplyTo) ? inReplyTo : null,
      direction: 'out',
      fromAddress: account.address,
      fromName: account.displayName,
      to: [{ address: to, name: null }],
      subject,
      body: text.slice(0, 20_000),
      hasAttachments: false,
      contactId,
      dealId,
      authorUserId: userId,
      status,
      error,
      sentAt: at,
      createdAt: at,
      trackToken: status === 'sent' ? trackToken : null,
      openedAt: null,
      openCount: 0,
    }
    // Only mail tied to a CRM record is kept; anything else just goes out.
    if (contactId || dealId) await deps.mail.insertMessage(message)
    // Gmail and Outlook file SMTP mail into «Sent» themselves; others need an IMAP copy.
    if (status === 'sent' && !/(gmail|office365)\.com$/.test(account.smtpHost))
      void transport.appendSent(server(account), mail.data).catch(() => undefined)
    return message
  }

  app.post(`${base}/send`, async (c) => {
    const { workspaceId, userId } = await access(c, 'crm.write')
    const message = await send(workspaceId, userId, await jsonObject(c))
    return c.json({ message: messageDto(message) }, 201)
  })

  // --- Templates and open tracking ----------------------------------------------------------

  app.get(`${base}/templates`, async (c) => {
    const { workspaceId } = await access(c, 'crm.read')
    const items = await deps.mail.listTemplates(workspaceId)
    return c.json({ items: items.map(templateDto), tracking: Boolean(trackingBase) })
  })

  const templateInput = (body: Record<string, unknown>) => {
    const name = typeof body['name'] === 'string' ? body['name'].trim() : ''
    const subject = typeof body['subject'] === 'string' ? body['subject'].trim() : ''
    const text = typeof body['body'] === 'string' ? body['body'] : ''
    const problems: Record<string, string> = {}
    if (!name || name.length > 120) problems['name'] = 'REQUIRED'
    if (subject.length > 300 || /[\r\n]/.test(subject)) problems['subject'] = 'INVALID'
    if (!text.trim() || text.length > 20_000) problems['body'] = 'REQUIRED'
    if (Object.keys(problems).length) throw invalid(problems)
    return { name, subject, body: text }
  }

  app.post(`${base}/templates`, async (c) => {
    const { workspaceId, userId } = await access(c, 'crm.write')
    const input = templateInput(await jsonObject(c))
    if ((await deps.mail.listTemplates(workspaceId)).length >= MAX_TEMPLATES)
      throw new HttpError(409, 'MAIL_TEMPLATE_LIMIT', 'errors.conflict')
    const at = now().toISOString()
    const template: MailTemplate = {
      id: `mlt_${randomUUID()}`,
      workspaceId,
      ...input,
      createdBy: userId,
      createdAt: at,
      updatedAt: at,
    }
    await deps.mail.saveTemplate(template)
    return c.json({ template: templateDto(template) }, 201)
  })

  app.patch(`${base}/templates/:templateId`, async (c) => {
    const { workspaceId } = await access(c, 'crm.write')
    const current = (await deps.mail.listTemplates(workspaceId)).find(
      (item) => item.id === c.req.param('templateId'),
    )
    if (!current) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const input = templateInput({ ...current, ...(await jsonObject(c)) })
    const template = { ...current, ...input, updatedAt: now().toISOString() }
    await deps.mail.saveTemplate(template)
    return c.json({ template: templateDto(template) })
  })

  app.delete(`${base}/templates/:templateId`, async (c) => {
    const { workspaceId } = await access(c, 'crm.write')
    if (!(await deps.mail.deleteTemplate(workspaceId, c.req.param('templateId'))))
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return c.json({ deleted: true })
  })

  /**
   * Open-tracking pixel. Public by design (mail clients fetch it without a session); the token
   * is 128 random bits, unknown tokens get the same image, and nothing about the letter leaks.
   */
  app.get('/mail/o/:file', async (c) => {
    const token = c.req.param('file').replace(/\.gif$/, '')
    if (TOKEN.test(token)) await deps.mail.markOpened(token, now().toISOString()).catch(() => false)
    return c.body(PIXEL, 200, {
      'content-type': 'image/gif',
      'cache-control': 'no-store, no-cache, must-revalidate, private',
      'referrer-policy': 'no-referrer',
    })
  })

  return { sync, syncAll, send }
}

/** Polls every connected mailbox; one mailbox at a time so a slow server cannot pile up. */
export function startMailSyncScheduler(syncAll: () => Promise<void>, everyMs = 5 * 60_000) {
  let stopped = false
  let timer: NodeJS.Timeout | undefined
  const tick = async () => {
    try {
      await syncAll()
    } catch {
      // Per-account failures are recorded on the account; keep the loop alive.
    }
    if (!stopped) timer = setTimeout(() => void tick(), everyMs)
  }
  timer = setTimeout(() => void tick(), 30_000)
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}
