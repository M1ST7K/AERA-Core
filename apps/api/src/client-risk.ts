import { createHash } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type {
  AccessPolicyStore,
  ClientRiskEpisodeStore,
  CommerceBookStore,
  CrmStore,
  ServiceDeskStore,
} from '@aera/db'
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
  type HealthFactor,
  type LifecycleSubject,
  type Workspace,
  type WorkspaceRole,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'
import { loadAccessActor } from './record-access'
import type { ExtraAlert } from './telegram-notifications'
import { escapeHtml, type Lang } from './telegram-text'

export type ClientRiskDeps = {
  commerce: CommerceBookStore
  crm: CrmStore
  desk?: ServiceDeskStore
  policies?: AccessPolicyStore
}

export type ClientRiskResult = { rules: ClientRiskRules; items: ClientAssessment[] }
const OPEN_TICKETS = ['new', 'open', 'pending', 'on_hold'] as const
const refKey = (ref: ClientRef) => `${ref.type}:${ref.id}`
type ClientLinks = { companyId: string | null; contactId: string | null }
const LIFECYCLE_CRM_COMPANY = 'crmCompanyId'
const LIFECYCLE_CRM_CONTACT = 'crmContactId'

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
          if (record.objectType === 'contact' && !record.deletedAt)
            companyOf.set(record.id, record.primaryCompanyId)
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

function lifecycleLinks(subject: LifecycleSubject): ClientLinks | null {
  const companyId = subject.attributes[LIFECYCLE_CRM_COMPANY]?.trim() || null
  const contactId = subject.attributes[LIFECYCLE_CRM_CONTACT]?.trim() || null
  // The relationship must be explicit and unambiguous. Old subjects without a link stay ignored.
  if ((companyId === null) === (contactId === null)) return null
  return { companyId, contactId }
}

async function lifecycleSubjectRefs(
  crm: CrmStore,
  workspaceId: string,
  subjects: readonly LifecycleSubject[],
  subjectIds: readonly string[],
): Promise<Map<string, ClientRef>> {
  const wanted = new Set(subjectIds.filter(Boolean))
  const linksBySubject = new Map<string, ClientLinks>()
  for (const subject of subjects) {
    if (!wanted.has(subject.id)) continue
    const links = lifecycleLinks(subject)
    if (links) linksBySubject.set(subject.id, links)
  }
  if (!linksBySubject.size) return new Map()

  const resolver = clientResolver(crm, workspaceId)
  await resolver.learn([...linksBySubject.values()])
  const candidates = new Map<string, ClientRef>()
  for (const [subjectId, links] of linksBySubject) {
    const ref = resolver.clientOf(links)
    if (ref) candidates.set(subjectId, ref)
  }

  // Explicit links still have to resolve to a live CRM record. This prevents orphan/fabricated IDs
  // in lifecycle attributes from creating a churn-risk client that cannot be opened in CRM.
  const valid = new Set<string>()
  for (const type of ['company', 'contact'] as const) {
    const ids = [
      ...new Set(
        [...candidates.values()].filter((ref) => ref.type === type).map((ref) => ref.id),
      ),
    ]
    for (let i = 0; i < ids.length; i += 500) {
      for (const record of await crm.getRecords(workspaceId, type, ids.slice(i, i + 500)))
        if (!record.deletedAt) valid.add(refKey({ type, id: record.id }))
    }
  }

  return new Map([...candidates].filter(([, ref]) => valid.has(refKey(ref))))
}

export async function loadClientRisk(
  deps: ClientRiskDeps,
  repo: Pick<WorkspaceRepository, 'customerLifecycle'>,
  workspace: Workspace,
  now: Date,
): Promise<ClientRiskResult> {
  const rules = resolveClientRiskRules(workspace.clientRiskRules)
  const [subscriptions, invoices, payments, subjects, feedback, health] = await Promise.all([
    deps.commerce.all(workspace.id, 'subscription'),
    deps.commerce.all(workspace.id, 'invoice'),
    deps.commerce.all(workspace.id, 'payment'),
    repo.customerLifecycle.listSubjects(),
    repo.customerLifecycle.listFeedback(),
    repo.customerLifecycle.listHealth(),
  ])

  const resolver = clientResolver(deps.crm, workspace.id)
  await resolver.learn([...subscriptions, ...invoices])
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
    const ref = resolver.clientOf(sub)
    if (!ref) continue
    ;(inputOf(ref).subscriptions as ClientRiskInput['subscriptions'][number][]).push({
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
    const ref = resolver.clientOf(invoice)
    if (!ref) continue
    // Payments/refunds remain historical facts even when the source invoice is later voided.
    invoiceClient.set(invoice.id, ref)
    if (invoice.status === 'draft' || invoice.status === 'void') continue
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

  if (deps.desk) {
    let cursor: string | undefined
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
        // The desk's `breached` filter includes first-response misses too; churn risk uses the
        // customer's unresolved service outcome, so only a missed resolution deadline counts.
        const due = ticket.resolutionDueAt ? Date.parse(ticket.resolutionDueAt) : Number.NaN
        if (!Number.isFinite(due) || due >= now.getTime()) continue
        const ref = resolver.clientOf(ticket)
        if (ref) (inputOf(ref).breachedTicketIds as string[]).push(ticket.id)
      }
      if (!result.nextCursor) break
      cursor = result.nextCursor
    }
  }

  const lifecycleIds = [
    ...feedback.flatMap((item) => (item.subjectId ? [item.subjectId] : [])),
    ...health.map((item) => item.subjectId),
  ]
  const subjectRefs = await lifecycleSubjectRefs(deps.crm, workspace.id, subjects, lifecycleIds)
  const attachedFeedback = new Set<string>()
  const healthByClient = new Map<string, HealthFactor[]>()
  for (const [subjectId, ref] of subjectRefs) {
    const input = inputOf(ref)
    const subjectNps = feedback.filter(
      (item) => item.kind === 'nps' && item.subjectId === subjectId,
    )
    ;(input.nps as ClientRiskInput['nps'][number][]).push(
      ...subjectNps.map((item) => ({
        id: item.id,
        score: item.score,
        respondedAt: item.respondedAt,
      })),
    )
    for (const item of subjectNps) attachedFeedback.add(item.id)
    const key = refKey(ref)
    const factors = healthByClient.get(key) ?? []
    factors.push(...health.filter((factor) => factor.subjectId === subjectId))
    healthByClient.set(key, factors)
  }

  // Feedback may legally be attached only to a help-desk ticket. Resolve those rows through the
  // ticket's CRM relationship as a fallback; getTicket also covers solved/closed tickets that are
  // intentionally absent from the breached-open-ticket scan above.
  if (deps.desk) {
    const ticketFeedback = feedback.filter(
      (item) => item.kind === 'nps' && item.ticketId && !attachedFeedback.has(item.id),
    )
    const ticketIds = [...new Set(ticketFeedback.map((item) => item.ticketId!))]
    const ticketById = new Map<
      string,
      NonNullable<Awaited<ReturnType<ServiceDeskStore['getTicket']>>>
    >()
    for (const ticketId of ticketIds) {
      const ticket = await deps.desk.getTicket(workspace.id, ticketId)
      if (ticket) ticketById.set(ticketId, ticket)
    }
    await resolver.learn([...ticketById.values()])
    for (const item of ticketFeedback) {
      const ticket = ticketById.get(item.ticketId!)
      if (!ticket) continue
      const ref = resolver.clientOf(ticket)
      if (!ref) continue
      ;(inputOf(ref).nps as ClientRiskInput['nps'][number][]).push({
        id: item.id,
        score: item.score,
        respondedAt: item.respondedAt,
      })
      attachedFeedback.add(item.id)
    }
  }

  for (const [key, factors] of healthByClient) {
    const input = inputs.get(key)
    if (input) input.health = healthFromFactors(factors)
  }

  for (const type of ['company', 'contact'] as const) {
    const ids = [...inputs.values()].filter((i) => i.ref.type === type).map((i) => i.ref.id)
    if (!ids.length) continue
    for (const record of await deps.crm.getRecords(workspace.id, type, ids)) {
      const input = inputs.get(refKey({ type, id: record.id }))
      if (!input || record.deletedAt) continue
      input.name = nameOf(record)
      input.ownerId = record.ownerUserId
    }
  }

  return {
    rules,
    items: sortClientAssessments([...inputs.values()].map((input) => assessClient(input, rules, now))),
  }
}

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
    const permitted = items.filter(visible)
    const counts = { onboarding: 0, active: 0, usage_drop: 0, renewal: 0, churn_risk: 0 }
    for (const item of permitted) counts[item.state] += 1
    return c.json({
      rules,
      counts,
      items: permitted.slice(0, 500),
    })
  })
}

export function clientRiskEpisodeKey(workspaceId: string, ref: ClientRef, episode: number): string {
  const digest = createHash('sha256')
    .update(`${workspaceId}|${refKey(ref)}|${episode}`)
    .digest('hex')
    .slice(0, 24)
  return `client-risk:${digest}`
}

const TASK_TEXT = {
  ru: {
    signal: 'Клиент в риске оттока',
    body: 'Свяжитесь с клиентом из сигнала AERA и зафиксируйте результат в задаче.',
  },
  en: {
    signal: 'Client at risk of churn',
    body: 'Contact the client from the AERA risk signal and record the outcome in the task.',
  },
} as const

export type ClientRiskSignal = {
  key: string
  title: string
  body: string
  link: string
  permission: 'commerce.read'
  item: ClientAssessment
}

/**
 * Typical automation action: one manager call-task per persistent risk episode.
 * CRM identity, record id and risk reasons deliberately stay out of the workspace-wide task API;
 * the assigned manager gets that context only through the record-scoped AERA signal.
 */
export async function runClientRiskActions(
  deps: ClientRiskDeps & {
    episodes: ClientRiskEpisodeStore
    isActiveMember: (userId: string) => Promise<boolean>
  },
  repo: Pick<WorkspaceRepository, 'customerLifecycle' | 'work'>,
  workspace: Workspace,
  lang: Lang,
  at: Date,
): Promise<ClientRiskSignal[]> {
  const { items } = await loadClientRisk(deps, repo, workspace, at)
  const seen = items.map((item) => item.ref)
  const atIso = at.toISOString()
  const t = TASK_TEXT[lang]
  const known = new Set(
    await repo.work().read((engine) => engine.snapshot().idempotency.map((row) => row.key)),
  )
  const signals: ClientRiskSignal[] = []
  try {
    for (const item of items) {
      const transition = await deps.episodes.transition(
        workspace.id,
        item.ref,
        item.state === 'churn_risk',
        atIso,
      )
      if (!transition.active) continue
      const key = clientRiskEpisodeKey(workspace.id, item.ref, transition.episode)
      const reasons = item.reasons.map((reason) => clientRiskReasonText(reason, lang))
      const ownerId = item.ownerId && (await deps.isActiveMember(item.ownerId)) ? item.ownerId : null
      if (ownerId && !known.has(key)) {
        await repo.work().commit({ key, hash: key }, (engine) => ({
          status: 201,
          body: engine.createTask(
            {
              title: t.signal,
              body: t.body,
              type: 'call',
              ownerId,
              origin: 'system',
            },
            'system',
          ),
        }))
        known.add(key)
      }
      signals.push({
        key,
        title: t.signal,
        body: reasons.join('; '),
        link: `/records/${item.ref.type === 'company' ? 'organizations' : 'people'}/${item.ref.id}`,
        permission: 'commerce.read',
        item,
      })
    }
  } finally {
    await deps.episodes.finishSweep(workspace.id, seen, atIso)
  }
  return signals
}

export function clientRiskTelegramAlerts(
  deps: ClientRiskDeps & { episodes?: ClientRiskEpisodeStore },
  now: () => Date = () => new Date(),
) {
  return async (input: {
    repo: WorkspaceRepository
    workspace: Workspace
    userId: string
    role: WorkspaceRole
    lang: Lang
  }): Promise<ExtraAlert[]> => {
    if (!workspaceRoleHasPermission(input.role, 'commerce.read')) return []
    const episodes =
      deps.episodes ??
      (input.repo as WorkspaceRepository & { clientRiskEpisodes?: ClientRiskEpisodeStore })
        .clientRiskEpisodes
    if (!episodes) return []
    const at = now()
    const { items } = await loadClientRisk(deps, input.repo, input.workspace, at)
    const visible = await crmIdentityAccess(
      deps.policies,
      input.workspace.id,
      input.userId,
      input.role,
    )
    const keyed: Array<{ key: string; item: ClientAssessment }> = []
    for (const item of items) {
      if (item.state !== 'churn_risk' || !visible(item)) continue
      const transition = await episodes.transition(
        input.workspace.id,
        item.ref,
        true,
        at.toISOString(),
      )
      keyed.push({
        key: clientRiskEpisodeKey(input.workspace.id, item.ref, transition.episode),
        item,
      })
    }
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
      ? '\n\nAction: contact the client and record the outcome in AERA.'
      : '\n\nДействие: связаться с клиентом и зафиксировать результат в AERA.'
  const tail = (more: number) =>
    more > 0 ? (lang === 'en' ? `\n…and ${more} more` : `\n…и ещё ${more}`) : ''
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
