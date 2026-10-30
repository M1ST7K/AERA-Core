import { createHash } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { AccessPolicyStore, CommerceBookStore, CrmStore, ServiceDeskStore } from '@aera/db'
import {
  assessClient,
  clientRiskReasonText,
  healthFromFactors,
  recordListFilter,
  resolveClientRiskRules,
  sortClientAssessments,
  workspaceRoleHasPermission,
  type ClientAssessment,
  type ClientRef,
  type ClientRiskInput,
  type ClientRiskRules,
  type CrmRecord,
  type Workspace,
  type WorkspaceRole,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'
import { loadAccessActor } from './record-access'
import type { ExtraAlert } from './telegram-notifications'
import { escapeHtml, type Lang } from './telegram-text'

/**
 * «Клиент в риске оттока» (ТЗ 7): client states from the commerce book, the help desk and the
 * recorded feedback and health, with the workspace's rules. The cabinet list, the signal and
 * the manager's task share one assessment. See docs/product/client-risk.md.
 */

export type ClientRiskDeps = {
  commerce: CommerceBookStore
  crm: CrmStore
  desk?: ServiceDeskStore
  /** Record access: a CRM name or owner is shown only to members who may read that record. */
  policies?: AccessPolicyStore
}

export type ClientRiskResult = { rules: ClientRiskRules; items: ClientAssessment[] }

const OPEN_TICKETS = ['new', 'open', 'pending', 'on_hold'] as const

const refKey = (ref: ClientRef) => `${ref.type}:${ref.id}`

type ClientLinks = { companyId: string | null; contactId: string | null }

/**
 * Resolves documents to one client: a contact that belongs to a CRM company counts as that
 * company, so its invoices and tickets are not split from the company's own.
 */
function clientResolver(crm: CrmStore, workspaceId: string) {
  const companyOf = new Map<string, string | null>()
  return {
    async learn(links: readonly ClientLinks[]) {
      const ids = [
        ...new Set(
          links
            .filter((item) => !item.companyId && item.contactId && !companyOf.has(item.contactId))
            .map((item) => item.contactId!),
        ),
      ]
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500)
        const records = await crm.getRecords(workspaceId, 'contact', chunk)
        for (const id of chunk) companyOf.set(id, null)
        for (const record of records)
          if (record.objectType === 'contact') companyOf.set(record.id, record.primaryCompanyId)
      }
    },
    clientOf(links: ClientLinks): ClientRef | null {
      if (links.companyId) return { type: 'company', id: links.companyId }
      if (!links.contactId) return null
      const company = companyOf.get(links.contactId)
      return company ? { type: 'company', id: company } : { type: 'contact', id: links.contactId }
    },
  }
}

function nameOf(record: CrmRecord | undefined): string | null {
  if (!record) return null
  if (record.objectType === 'contact')
    return [record.firstName, record.lastName].filter(Boolean).join(' ') || record.email || null
  return record.name
}

export async function loadClientRisk(
  deps: ClientRiskDeps,
  repo: Pick<WorkspaceRepository, 'customerLifecycle'>,
  workspace: Workspace,
  now: Date,
): Promise<ClientRiskResult> {
  const rules = resolveClientRiskRules(workspace.clientRiskRules)
  const [subscriptions, invoices, payments] = await Promise.all([
    deps.commerce.all(workspace.id, 'subscription'),
    deps.commerce.all(workspace.id, 'invoice'),
    deps.commerce.all(workspace.id, 'payment'),
  ])

  const resolver = clientResolver(deps.crm, workspace.id)
  await resolver.learn([...subscriptions, ...invoices])
  const clientOf = (links: ClientLinks) => resolver.clientOf(links)

  const inputs = new Map<string, ClientRiskInput>()
  const inputOf = (ref: ClientRef) => {
    const key = refKey(ref)
    let input = inputs.get(key)
    if (!input) {
      input = {
        ref,
        name: null,
        ownerId: null,
        subscriptions: [],
        invoices: [],
        payments: [],
        breachedTicketIds: [],
        nps: [],
        health: null,
      }
      inputs.set(key, input)
    }
    return input
  }

  for (const sub of subscriptions) {
    const ref = clientOf(sub)
    if (!ref) continue
    const input = inputOf(ref)
    ;(input.subscriptions as ClientRiskInput['subscriptions'][number][]).push({
      id: sub.id,
      status: sub.status,
      interval: sub.interval,
      startDate: sub.startDate,
      nextInvoiceDate: sub.nextInvoiceDate,
      cancelledAt: sub.cancelledAt,
    })
  }
  const invoiceClient = new Map<string, ClientRef>()
  for (const invoice of invoices) {
    const ref = clientOf(invoice)
    if (!ref || invoice.status === 'draft' || invoice.status === 'void') continue
    invoiceClient.set(invoice.id, ref)
    ;(inputOf(ref).invoices as ClientRiskInput['invoices'][number][]).push({
      id: invoice.id,
      status: invoice.status,
      dueDate: invoice.dueDate,
    })
  }
  for (const payment of payments) {
    const ref = invoiceClient.get(payment.invoiceId)
    if (!ref || payment.voidedAt) continue
    ;(inputOf(ref).payments as ClientRiskInput['payments'][number][]).push({
      kind: payment.kind,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      receivedAt: payment.receivedAt,
    })
  }
  if (inputs.size === 0) return { rules, items: [] }

  if (deps.desk) {
    let cursor: string | undefined
    // Every page is read: stopping early would silently drop the clients on later pages.
    for (;;) {
      const result = await deps.desk.listTickets(workspace.id, {
        statuses: OPEN_TICKETS,
        sla: 'breached',
        sort: 'due_asc',
        limit: 100,
        now: now.toISOString(),
        ...(cursor ? { cursor } : {}),
      })
      await resolver.learn(result.items)
      for (const ticket of result.items) {
        // `breached` also matches a missed first response; only a missed resolution counts here.
        const due = ticket.resolutionDueAt ? Date.parse(ticket.resolutionDueAt) : Number.NaN
        if (!Number.isFinite(due) || due >= now.getTime()) continue
        const ref = clientOf(ticket)
        const input = ref ? inputs.get(refKey(ref)) : undefined
        if (input) (input.breachedTicketIds as string[]).push(ticket.id)
      }
      if (!result.nextCursor) break
      cursor = result.nextCursor
    }
  }

  const [feedback, health] = await Promise.all([
    repo.customerLifecycle.listFeedback(),
    repo.customerLifecycle.listHealth(),
  ])
  for (const input of inputs.values()) {
    ;(input.nps as ClientRiskInput['nps'][number][]).push(
      ...feedback
        .filter((item) => item.kind === 'nps' && item.subjectId === input.ref.id)
        .map((item) => ({ id: item.id, score: item.score, respondedAt: item.respondedAt })),
    )
    input.health = healthFromFactors(health.filter((factor) => factor.subjectId === input.ref.id))
  }

  for (const type of ['company', 'contact'] as const) {
    const ids = [...inputs.values()].filter((i) => i.ref.type === type).map((i) => i.ref.id)
    if (!ids.length) continue
    for (const record of await deps.crm.getRecords(workspace.id, type, ids)) {
      const input = inputs.get(refKey({ type, id: record.id }))
      // A deleted contact or company keeps its commerce history but lends it no name or owner.
      if (!input || record.deletedAt) continue
      input.name = nameOf(record)
      input.ownerId = record.ownerUserId
    }
  }

  // The owner is the CRM owner only: whoever created the subscription is not the manager.
  const items = [...inputs.values()].map((input) => assessClient(input, rules, now))
  return { rules, items: sortClientAssessments(items) }
}

/**
 * Whether a member may read a client's CRM record (its name and owner). The commerce history
 * stays visible with `commerce.read`; only the CRM identity follows record access.
 */
export async function crmIdentityAccess(
  policies: AccessPolicyStore | undefined,
  workspaceId: string,
  userId: string,
  role: WorkspaceRole,
): Promise<(item: ClientAssessment) => boolean> {
  if (!policies) return () => true
  const loaded = await loadAccessActor(policies.forWorkspace(workspaceId), userId, role)
  const filters = {
    contact: recordListFilter(loaded.actor, 'contact', loaded.teams, 'read'),
    company: recordListFilter(loaded.actor, 'company', loaded.teams, 'read'),
  }
  return (item) => {
    const filter = filters[item.ref.type]
    if (filter.kind !== 'owned_by') return filter.kind === 'all'
    return item.ownerId !== null && filter.ownerIds.includes(item.ownerId)
  }
}

const withoutIdentity = (item: ClientAssessment): ClientAssessment => ({
  ...item,
  name: null,
  ownerId: null,
})

function access(deps: { auth: AuthService; store: TenantStore }) {
  return async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId') ?? ''
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, 'commerce.read'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
        required: 'commerce.read',
      })
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { repo, workspace, userId, role: membership.role }
  }
}

export function registerClientRiskRoutes(
  app: Hono<Env>,
  deps: ClientRiskDeps & { auth: AuthService; store: TenantStore; now?: () => Date },
) {
  const now = deps.now ?? (() => new Date())
  const guard = access(deps)
  app.get('/workspaces/:workspaceId/client-risk', async (c) => {
    const { repo, workspace, userId, role } = await guard(c)
    const { rules, items } = await loadClientRisk(deps, repo, workspace, now())
    const visible = await crmIdentityAccess(deps.policies, workspace.id, userId, role)
    const counts = { onboarding: 0, active: 0, declining: 0, renewal: 0, at_risk: 0 }
    for (const item of items) counts[item.state] += 1
    return c.json({
      rules,
      counts,
      items: items.slice(0, 500).map((item) => (visible(item) ? item : withoutIdentity(item))),
    })
  })
}

/** The key of one risk episode of one client: the same reasons keep the same key. */
export function clientRiskEpisodeKey(item: ClientAssessment): string {
  const digest = createHash('sha256')
    .update(`${refKey(item.ref)}|${item.riskKey ?? ''}`)
    .digest('hex')
    .slice(0, 24)
  return `client-risk:${digest}`
}

const TASK_TEXT = {
  ru: {
    title: (name: string) => `Клиент в риске оттока: ${name}`,
    signal: 'Клиент в риске оттока',
    unnamed: 'клиент без имени',
    body: (reasons: string[]) =>
      `Почему: ${reasons.join('; ')}.\n\nСвяжитесь с клиентом и отметьте в задаче, что договорились.`,
  },
  en: {
    title: (name: string) => `Client at risk of churn: ${name}`,
    signal: 'Client at risk of churn',
    unnamed: 'unnamed client',
    body: (reasons: string[]) =>
      `Why: ${reasons.join('; ')}.\n\nContact the client and note in the task what you agreed.`,
  },
} as const

/** The work engine refuses task bodies over 4 000 characters; a long reason list is cut. */
const TASK_BODY_MAX = 4000

function boundedBody(text: string): string {
  return text.length <= TASK_BODY_MAX ? text : `${text.slice(0, TASK_BODY_MAX - 1)}…`
}

export type ClientRiskSignal = {
  key: string
  title: string
  body: string
  link: string
  /** Only members who may read the commerce book are told. */
  permission: 'commerce.read'
}

/**
 * Creates a task for the client's manager once per risk episode and returns the cabinet signals.
 * The task goes to the client's CRM owner when that owner is an active member, else unassigned.
 */
export async function runClientRiskActions(
  deps: ClientRiskDeps & { isActiveMember: (userId: string) => Promise<boolean> },
  repo: Pick<WorkspaceRepository, 'customerLifecycle' | 'work'>,
  workspace: Workspace,
  lang: Lang,
  at: Date,
): Promise<ClientRiskSignal[]> {
  const { items } = await loadClientRisk(deps, repo, workspace, at)
  const risky = items.filter((item) => item.state === 'at_risk')
  if (!risky.length) return []
  const t = TASK_TEXT[lang]
  const known = new Set(
    await repo.work().read((engine) => engine.snapshot().idempotency.map((row) => row.key)),
  )
  const signals: ClientRiskSignal[] = []
  for (const item of risky) {
    const key = clientRiskEpisodeKey(item)
    const reasons = item.reasons.map((reason) => clientRiskReasonText(reason, lang))
    if (!known.has(key)) {
      const ownerId =
        item.ownerId && (await deps.isActiveMember(item.ownerId)) ? item.ownerId : null
      // The CRM owner may read the record; an unassigned task is seen by others, so it is unnamed.
      const name = (ownerId ? item.name : null) ?? t.unnamed
      await repo.work().commit({ key, hash: key }, (engine) => ({
        status: 201,
        body: engine.createTask(
          {
            title: t.title(name).slice(0, 200),
            body: boundedBody(t.body(reasons)),
            type: 'call',
            ownerId,
            origin: 'system',
            associations: [{ entityType: item.ref.type, entityId: item.ref.id }],
          },
          'system',
        ),
      }))
    }
    // The cabinet notice goes to every member with `commerce.read`, whatever records they may
    // read, so it carries no CRM name; the link opens the record under its own access rules.
    signals.push({
      key,
      title: t.signal,
      body: reasons.join('; '),
      link: `/records/${item.ref.type === 'company' ? 'organizations' : 'people'}/${item.ref.id}`,
      permission: 'commerce.read',
    })
  }
  return signals
}

/**
 * The Telegram alert: company names and reasons. A contact is a person, so the messenger gets
 * no name for it (152-ФЗ), only that a private client is at risk.
 */
export function clientRiskTelegramAlerts(deps: ClientRiskDeps, now: () => Date = () => new Date()) {
  return async (input: {
    repo: WorkspaceRepository
    workspace: Workspace
    userId: string
    role: WorkspaceRole
    lang: Lang
  }): Promise<ExtraAlert[]> => {
    if (!workspaceRoleHasPermission(input.role, 'commerce.read')) return []
    const { items } = await loadClientRisk(deps, input.repo, input.workspace, now())
    const visible = await crmIdentityAccess(
      deps.policies,
      input.workspace.id,
      input.userId,
      input.role,
    )
    const keyed = items
      .filter((item) => item.state === 'at_risk')
      .map((item) => ({
        key: clientRiskEpisodeKey(item),
        item: visible(item) ? item : withoutIdentity(item),
      }))
    if (!keyed.length) return []
    return [
      {
        keys: keyed.map(({ key }) => key),
        compose: (fresh) =>
          composeClientRiskAlert(
            input.workspace.name,
            keyed.filter(({ key }) => fresh.has(key)).map(({ item }) => item),
            input.lang,
          ),
      },
    ]
  }
}

/** Telegram's limit is 4096 characters; the raw HTML is longer than what it counts. */
const ALERT_MAX = 3900
const REASONS_MAX = 280

export function composeClientRiskAlert(
  workspaceName: string,
  items: readonly ClientAssessment[],
  lang: Lang = 'ru',
): string {
  const privateName = lang === 'en' ? 'Private client' : 'Клиент — физлицо'
  const hiddenName = lang === 'en' ? 'Client' : 'Клиент'
  const head =
    lang === 'en'
      ? `<b>⚠️ Clients at risk of churn · ${escapeHtml(workspaceName)}</b>\n\n`
      : `<b>⚠️ Клиенты в риске оттока · ${escapeHtml(workspaceName)}</b>\n\n`
  const foot =
    lang === 'en'
      ? '\n\nA task to contact each client is in AERA.'
      : '\n\nЗадача связаться с каждым клиентом уже в AERA.'
  const tail = (more: number) =>
    more > 0 ? (lang === 'en' ? `\n…and ${more} more` : `\n…и ещё ${more}`) : ''
  // One client's many overdue invoices must not push the message past Telegram's limit: each
  // client's reasons are cut short, and clients that no longer fit are counted instead.
  const lines: string[] = []
  for (const item of items.slice(0, 10)) {
    const name = item.ref.type === 'company' ? (item.name ?? hiddenName) : privateName
    const reasons = item.reasons.map((reason) => clientRiskReasonText(reason, lang)).join('; ')
    const why = reasons.length > REASONS_MAX ? `${reasons.slice(0, REASONS_MAX - 1)}…` : reasons
    const line = `• <b>${escapeHtml(name)}</b>: ${escapeHtml(why)}`
    const size = [...lines, line].join('\n').length + tail(items.length - lines.length - 1).length
    if (head.length + size + foot.length > ALERT_MAX) break
    lines.push(line)
  }
  return `${head}${lines.join('\n')}${tail(items.length - lines.length)}${foot}`
}
