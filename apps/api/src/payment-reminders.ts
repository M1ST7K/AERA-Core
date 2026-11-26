import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { CommerceBookStore } from '@aera/db'
import {
  invoiceBalanceMinor,
  isInvoiceOverdue,
  workspaceRoleHasPermission,
  type Invoice,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'

/** Sends one reminder email; the transport is the same authorised AERA sender as Sales mail. */
export type ReminderMail = (input: {
  workspaceId: string
  to: string
  subject: string
  text: string
}) => Promise<{ acceptanceId: string }>

export type PaymentRemindersDeps = {
  auth: AuthService
  store: Pick<TenantStore, 'listMemberships' | 'forWorkspace'>
  commerce: CommerceBookStore
  mail?: ReminderMail
  now?: () => Date
}

/** One reminder per invoice per week: a client is not chased every day. */
export const REMINDER_COOLDOWN_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000
const SUBJECT_MAX = 200
const TEXT_MAX = 4000
const SENT_LIMIT = 50

export type PaymentReminderItemDto = {
  invoiceId: string
  number: number | null
  buyerName: string
  buyerEmail: string | null
  currency: string
  totalMinor: number
  balanceMinor: number
  dueDate: string
  daysOverdue: number
  lastRemindedAt: string | null
  blockedBy: 'no_email' | 'recently_reminded' | null
  /** The invoice's CRM client (contact, else company); null when it is linked to none. */
  contactId: string | null
  companyId: string | null
}

export type PaymentRemindersDto = {
  workspaceName: string
  sendingAvailable: boolean
  cooldownDays: number
  due: PaymentReminderItemDto[]
  sent: Array<{ invoiceId: string; number: number | null; buyerName: string | null; at: string }>
}

function todayIn(timezone: string, at: Date): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(at)
  } catch {
    return at.toISOString().slice(0, 10)
  }
}

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS)

function field(body: Record<string, unknown>, key: string, max: number): string {
  const value = body[key]
  if (typeof value !== 'string' || !value.trim())
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [key]: 'REQUIRED' })
  if (value.length > max)
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [key]: 'TOO_LONG' })
  return value.trim()
}

/**
 * «Напоминания об оплате»: issued invoices past their due date with money still owed. The agent
 * proposes, a person approves; only then one email goes to the buyer, and the send is audited.
 */
export function registerPaymentReminderRoutes(app: Hono<Env>, deps: PaymentRemindersDeps): void {
  const now = deps.now ?? (() => new Date())
  // One send per invoice at a time: a double click or two approvers cannot both pass the cooldown
  // check before the first send is audited. The API runs as one process, so memory is enough.
  const sending = new Set<string>()

  const access = async (c: Context<Env>, permission: WorkspacePermission) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { requires: permission })
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { userId, workspaceId, repo, workspace, today: todayIn(workspace.timezone, now()) }
  }

  /** Last reminder per invoice, newest first, read back from the audit log. */
  const sentLog = async (repo: Awaited<ReturnType<typeof access>>['repo']) =>
    (await repo.listAudit())
      .filter((entry) => entry.action === 'payment_reminder_sent' && entry.targetType === 'invoice')
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))

  const item = (invoice: Invoice, today: string, last: string | null): PaymentReminderItemDto => {
    const recent =
      last !== null && now().getTime() - Date.parse(last) < REMINDER_COOLDOWN_DAYS * DAY_MS
    return {
      invoiceId: invoice.id,
      number: invoice.number,
      buyerName: invoice.buyer.name,
      buyerEmail: invoice.buyer.email,
      currency: invoice.currency,
      totalMinor: invoice.totals.totalMinor,
      balanceMinor: invoiceBalanceMinor(invoice),
      dueDate: invoice.dueDate as string,
      daysOverdue: daysBetween(invoice.dueDate as string, today),
      lastRemindedAt: last,
      blockedBy: !invoice.buyer.email ? 'no_email' : recent ? 'recently_reminded' : null,
      contactId: invoice.contactId,
      companyId: invoice.companyId,
    }
  }

  app.get('/workspaces/:workspaceId/payment-reminders', async (c) => {
    const actor = await access(c, 'commerce.read')
    const invoices = await deps.commerce.all(actor.workspaceId, 'invoice')
    const log = await sentLog(actor.repo)
    const lastFor = (id: string) => log.find((entry) => entry.targetId === id)?.at ?? null
    const due = invoices
      .filter((invoice) => isInvoiceOverdue(invoice, actor.today))
      .map((invoice) => item(invoice, actor.today, lastFor(invoice.id)))
      .sort((a, b) => b.daysOverdue - a.daysOverdue || b.balanceMinor - a.balanceMinor)
    const byId = new Map(invoices.map((invoice) => [invoice.id, invoice]))
    return c.json<PaymentRemindersDto>({
      workspaceName: actor.workspace.name,
      sendingAvailable: Boolean(deps.mail),
      cooldownDays: REMINDER_COOLDOWN_DAYS,
      due,
      sent: log.slice(0, SENT_LIMIT).map((entry) => ({
        invoiceId: entry.targetId,
        number: byId.get(entry.targetId)?.number ?? null,
        buyerName: byId.get(entry.targetId)?.buyer.name ?? null,
        at: entry.at,
      })),
    })
  })

  app.post('/workspaces/:workspaceId/payment-reminders/:invoiceId', async (c) => {
    const actor = await access(c, 'commerce.write')
    const body = await jsonObject(c)
    const subject = field(body, 'subject', SUBJECT_MAX)
    const text = field(body, 'text', TEXT_MAX)
    if (!deps.mail) throw new HttpError(503, 'MAIL_NOT_CONFIGURED', 'errors.mailNotConfigured')
    const invoice = await deps.commerce.get(actor.workspaceId, 'invoice', c.req.param('invoiceId'))
    if (!invoice) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    if (!isInvoiceOverdue(invoice, actor.today))
      throw new HttpError(409, 'NOT_OVERDUE', 'errors.reminderNotOverdue')
    const claim = `${actor.workspaceId}:${invoice.id}`
    if (sending.has(claim))
      throw new HttpError(409, 'RECENTLY_REMINDED', 'errors.reminderRecentlySent')
    sending.add(claim)
    try {
      const last =
        (await sentLog(actor.repo)).find((entry) => entry.targetId === invoice.id)?.at ?? null
      const current = item(invoice, actor.today, last)
      if (current.blockedBy === 'no_email')
        throw new HttpError(409, 'NO_EMAIL', 'errors.reminderNoEmail')
      if (current.blockedBy === 'recently_reminded')
        throw new HttpError(409, 'RECENTLY_REMINDED', 'errors.reminderRecentlySent')

      await deps.mail({
        workspaceId: actor.workspaceId,
        to: invoice.buyer.email as string,
        subject,
        text,
      })
      const at = now().toISOString()
      await actor.repo.appendAudit({
        id: `payment_reminder:${randomUUID()}`,
        actorId: actor.userId,
        action: 'payment_reminder_sent',
        targetType: 'invoice',
        targetId: invoice.id,
        at,
        details: {
          number: invoice.number,
          balanceMinor: current.balanceMinor,
          currency: invoice.currency,
          daysOverdue: current.daysOverdue,
        },
      })
      return c.json({ sent: true, invoiceId: invoice.id, at })
    } finally {
      sending.delete(claim)
    }
  })
}
