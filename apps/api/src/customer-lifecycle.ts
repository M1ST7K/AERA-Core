import type { CrmStore } from '@aera/db'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  ACTION_CONFIRMATION,
  LIFECYCLE_CONTRACT_VERSION,
  marketingDeliverySummary,
  type LifecycleEffect,
  LifecycleValidationError,
  actionsForKind,
  budgetSpent,
  chooseAssignee,
  defaultResourceStatus,
  dynamicMembers,
  effectResult,
  feedbackScore,
  healthFromFactors,
  isDangerousAction,
  isResourceKind,
  pageRows,
  parseSegmentRule,
  serviceAnalytics,
  type DangerousAction,
  type FeedbackKind,
  type LifecycleArea,
  type LifecycleResource,
  type LifecycleSegment,
  type ListedRow,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Context } from 'hono'
import type { Hono } from 'hono'
import { HttpError, jsonObject, type Env } from './http'
import { canonicalContacts, parseEmailAudience, snapshotEmailDeliveries } from './marketing-email'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CURRENCY = /^[A-Z]{3}$/

type Access = (
  c: Context<Env>,
  permission: WorkspacePermission,
) => Promise<{ repo: WorkspaceRepository }>

function isControl(char: string) {
  const code = char.charCodeAt(0)
  return code <= 31 || code === 127
}

function text(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new LifecycleValidationError('INVALID_BODY')
  const clean = [...value]
    .filter((char) => !isControl(char))
    .join('')
    .trim()
  if (!clean || clean.length > max) throw new LifecycleValidationError('INVALID_BODY')
  return clean
}

function optionalInteger(value: unknown, min: number, max: number): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw new LifecycleValidationError('OUT_OF_RANGE')
  return value
}

function stringList(value: unknown): string[] | null {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length > 80))
    throw new LifecycleValidationError('INVALID_BODY')
  return value
}

function guard(error: unknown): never {
  if (error instanceof LifecycleValidationError)
    throw new HttpError(400, error.code, 'errors.validation')
  throw error
}

async function audit(
  repo: WorkspaceRepository,
  actorId: string,
  action: 'lifecycle_changed' | 'lifecycle_effect_queued',
  targetId: string,
  at: string,
  details: Record<string, string | number | boolean | null>,
) {
  const id = randomUUID()
  await repo.appendAudit({
    id,
    actorId,
    action,
    targetType: 'customer_lifecycle',
    targetId,
    at,
    details,
  })
  return id
}

export function registerCustomerLifecycleRoutes(
  app: Hono<Env>,
  deps: {
    store: TenantStore
    now: () => Date
    access: Access
    contacts?: Pick<CrmStore, 'getRecords'>
  },
) {
  const at = () => deps.now().toISOString()

  app.get('/workspaces/:workspaceId/customer-lifecycle', async (c) => {
    const { repo } = await deps.access(c, 'customerLifecycle.read')
    const area = c.req.query('area')
    if (area !== 'marketing' && area !== 'service')
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const section = c.req.query('section') ?? null
    const q = c.req.query('q') ?? null
    if (q && (q.length > 200 || [...q].some(isControl)))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const sort = c.req.query('sort') === 'name' ? 'name' : 'updatedAt'
    const limitRaw = c.req.query('limit')
    const limit = limitRaw === undefined ? 50 : Number(limitRaw)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const cursor = c.req.query('cursor') ?? null
    if (cursor && !/^[A-Za-z0-9_-]{1,80}$/.test(cursor))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const rows = await listed(repo, area, at())
    const filtered = section ? rows.filter((row) => row.kind === section) : rows
    const page = pageRows(filtered, { q, sort, cursor, limit })
    return c.json({
      contractVersion: LIFECYCLE_CONTRACT_VERSION,
      area,
      asOf: at(),
      stale: false,
      records: page.rows,
      page: { nextCursor: page.nextCursor, limit },
    })
  })

  app.get('/workspaces/:workspaceId/customer-lifecycle/analytics', async (c) => {
    const { repo } = await deps.access(c, 'customerLifecycle.read')
    const life = repo.customerLifecycle
    const [tickets, feedback, health] = await Promise.all([
      life.listTickets(),
      life.listFeedback(),
      life.listHealth(),
    ])
    return c.json({
      contractVersion: LIFECYCLE_CONTRACT_VERSION,
      asOf: at(),
      stale: false,
      service: serviceAnalytics({ tickets, feedback, now: at() }),
      health: { value: healthFromFactors(health), ids: health.map((factor) => factor.id) },
    })
  })

  app.post('/workspaces/:workspaceId/customer-lifecycle/subjects', async (c) => {
    const { repo } = await deps.access(c, 'customerLifecycle.message')
    const body = await jsonObject(c)
    const displayName = text(body['displayName'], 200)
    if (!displayName) throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const attributes: Record<string, string> = {}
    if (body['attributes'] !== undefined) {
      if (
        !body['attributes'] ||
        typeof body['attributes'] !== 'object' ||
        Array.isArray(body['attributes'])
      )
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
      for (const [key, value] of Object.entries(body['attributes'] as Record<string, unknown>)) {
        if (typeof value !== 'string')
          throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
        attributes[key] = value
      }
    }
    const row = { id: `sub_${randomUUID()}`, displayName, attributes, updatedAt: at() }
    await repo.customerLifecycle.saveSubject(row)
    await audit(repo, c.get('userId'), 'lifecycle_changed', row.id, row.updatedAt, {
      kind: 'subject',
    })
    return c.json(row, 201)
  })

  app.post('/workspaces/:workspaceId/customer-lifecycle/segments', async (c) => {
    const { repo } = await deps.access(c, 'customerLifecycle.message')
    const body = await jsonObject(c)
    const name = text(body['name'], 200)
    const rawMode = body['mode']
    if (!name || (rawMode !== 'static' && rawMode !== 'dynamic'))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const mode = rawMode
    let rules: LifecycleSegment['rules'] = null
    if (mode === 'dynamic') {
      try {
        rules = parseSegmentRule(body['rules'])
      } catch (error) {
        guard(error)
      }
    }
    const row: LifecycleSegment = { id: `seg_${randomUUID()}`, name, mode, rules, updatedAt: at() }
    await repo.customerLifecycle.saveSegment(row)
    if (mode === 'dynamic' && rules) {
      const subjects = await repo.customerLifecycle.listSubjects()
      await repo.customerLifecycle.replaceMembers(
        row.id,
        dynamicMembers(row, subjects, row.updatedAt),
      )
    }
    await audit(repo, c.get('userId'), 'lifecycle_changed', row.id, row.updatedAt, {
      kind: 'segment',
      mode,
    })
    const members = await repo.customerLifecycle.listMembers(row.id)
    return c.json({ ...row, members }, 201)
  })

  app.post('/workspaces/:workspaceId/customer-lifecycle/segments/:segmentId/members', async (c) => {
    const { repo } = await deps.access(c, 'customerLifecycle.message')
    const segmentId = c.req.param('segmentId')
    const segments = await repo.customerLifecycle.listSegments()
    const segment = segments.find((item) => item.id === segmentId)
    if (!segment) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    if (segment.mode !== 'static')
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const body = await jsonObject(c)
    const subjectId = text(body['subjectId'], 80)
    if (!subjectId) throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const subjects = await repo.customerLifecycle.listSubjects()
    if (!subjects.some((subject) => subject.id === subjectId))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const member = { segmentId, subjectId, ruleId: null, evaluatedAt: at() }
    await repo.customerLifecycle.addMember(member)
    await audit(repo, c.get('userId'), 'lifecycle_changed', segmentId, member.evaluatedAt, {
      kind: 'segment_member',
      subjectId,
    })
    return c.json(member, 201)
  })

  app.post('/workspaces/:workspaceId/customer-lifecycle/resources', async (c) => {
    const { repo } = await deps.access(c, 'customerLifecycle.message')
    const body = await jsonObject(c)
    const kind = body['kind']
    if (typeof kind !== 'string' || !isResourceKind(kind))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const name = text(body['name'], 200)
    if (!name) throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    let resource: LifecycleResource
    try {
      resource = resourceFromBody(kind, name, body, at())
    } catch (error) {
      guard(error)
    }
    await repo.customerLifecycle.saveResource(resource!)
    await audit(repo, c.get('userId'), 'lifecycle_changed', resource!.id, resource!.updatedAt, {
      kind,
    })
    return c.json(await presentResource(repo, resource!), 201)
  })

  app.post(
    '/workspaces/:workspaceId/customer-lifecycle/resources/:resourceId/audience',
    async (c) => {
      const { repo } = await deps.access(c, 'customerLifecycle.message')
      const resource = await repo.customerLifecycle.getResource(c.req.param('resourceId'))
      if (!resource) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
      if (!['marketing_email', 'email_variant', 'campaign'].includes(resource.kind))
        throw new HttpError(400, 'MARKETING_RESOURCE_KIND_MISMATCH', 'errors.validation')
      const body = await jsonObject(c)
      const contactIds = parseEmailAudience(body)
      await canonicalContacts(deps.contacts, repo.workspaceId, contactIds)
      const audience = { resourceId: resource.id, contactIds, updatedAt: at() }
      await repo.customerLifecycle.saveEmailAudience(audience)
      await audit(repo, c.get('userId'), 'lifecycle_changed', resource.id, audience.updatedAt, {
        kind: 'crm_contact_audience',
        contacts: contactIds.length,
      })
      return c.json({ type: 'crm_contacts', ...audience })
    },
  )

  app.get('/workspaces/:workspaceId/customer-lifecycle/effects/:effectId/recipients', async (c) => {
    const { repo } = await deps.access(c, 'customerLifecycle.message')
    const effect = (await repo.customerLifecycle.listEffects()).find(
      (row) => row.id === c.req.param('effectId'),
    )
    if (!effect) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return c.json(await presentStoredEffect(repo, effect))
  })

  app.post('/workspaces/:workspaceId/customer-lifecycle/tickets', async (c) => {
    const { repo } = await deps.access(c, 'customerLifecycle.message')
    const body = await jsonObject(c)
    const subject = text(body['subject'], 200)
    const channel = text(body['channel'], 40)
    const customerId = text(body['customerId'], 80)
    if (!subject || !channel || !customerId)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const skill = text(body['skill'], 80)
    const dueAt = text(body['dueAt'], 40)
    if (dueAt && Number.isNaN(Date.parse(dueAt)))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const life = repo.customerLifecycle
    const agents = (await life.listResources()).filter((row) => row.kind === 'agent')
    const tickets = await life.listTickets()
    const openByAgent = new Map<string, number>()
    for (const ticket of tickets) {
      if (ticket.assigneeId && ticket.status !== 'closed')
        openByAgent.set(ticket.assigneeId, (openByAgent.get(ticket.assigneeId) ?? 0) + 1)
    }
    const assigneeId = chooseAssignee({ skill, agents, openByAgent })
    const row = {
      id: `tkt_${randomUUID()}`,
      subject,
      status: 'open',
      channel,
      customerId,
      assigneeId,
      skill,
      openedAt: at(),
      dueAt,
      closedAt: null,
    }
    await life.saveTicket(row)
    await audit(repo, c.get('userId'), 'lifecycle_changed', row.id, row.openedAt, {
      kind: 'ticket',
      channel,
      assigneeId,
    })
    return c.json(row, 201)
  })

  app.post('/workspaces/:workspaceId/customer-lifecycle/messages', async (c) => {
    const { repo } = await deps.access(c, 'customerLifecycle.message')
    const body = await jsonObject(c)
    const ticketId = text(body['ticketId'], 80)
    const channel = text(body['channel'], 40)
    const message = text(body['body'], 4000)
    if (!ticketId || !channel || !message)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const tickets = await repo.customerLifecycle.listTickets()
    if (!tickets.some((ticket) => ticket.id === ticketId))
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const row = { id: `msg_${randomUUID()}`, ticketId, channel, body: message, at: at() }
    await repo.customerLifecycle.saveMessage(row)
    await audit(repo, c.get('userId'), 'lifecycle_changed', row.id, row.at, {
      kind: 'ticket_message',
      ticketId,
      channel,
    })
    return c.json(row, 201)
  })

  app.post('/workspaces/:workspaceId/customer-lifecycle/feedback', async (c) => {
    const { repo } = await deps.access(c, 'customerLifecycle.message')
    const body = await jsonObject(c)
    const kind = body['kind']
    if (kind !== 'nps' && kind !== 'csat' && kind !== 'ces')
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    let score: number
    try {
      score = feedbackScore(kind, body['score'])
    } catch (error) {
      guard(error)
    }
    const row = {
      id: `fb_${randomUUID()}`,
      kind: kind as FeedbackKind,
      score: score!,
      ticketId: text(body['ticketId'], 80),
      subjectId: text(body['subjectId'], 80),
      respondedAt: at(),
    }
    await repo.customerLifecycle.saveFeedback(row)
    await audit(repo, c.get('userId'), 'lifecycle_changed', row.id, row.respondedAt, {
      kind,
      score: row.score,
    })
    return c.json(row, 201)
  })

  app.post('/workspaces/:workspaceId/customer-lifecycle/health-factors', async (c) => {
    const { repo } = await deps.access(c, 'customerLifecycle.message')
    const body = await jsonObject(c)
    const subjectId = text(body['subjectId'], 80)
    const factor = text(body['factor'], 80)
    const evidence = text(body['evidence'], 500)
    if (!subjectId || !factor || !evidence)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const weight = optionalInteger(body['weight'], 0, 100)
    if (weight === null) throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const row = { id: `hf_${randomUUID()}`, subjectId, factor, evidence, weight, recordedAt: at() }
    await repo.customerLifecycle.saveHealth(row)
    const factors = await repo.customerLifecycle.listHealth(subjectId)
    await audit(repo, c.get('userId'), 'lifecycle_changed', row.id, row.recordedAt, {
      kind: 'health_factor',
      subjectId,
    })
    return c.json({ ...row, health: healthFromFactors(factors) }, 201)
  })

  app.post('/workspaces/:workspaceId/customer-lifecycle/actions', async (c) => {
    const body = await jsonObject(c)
    const actionRaw = typeof body['action'] === 'string' ? body['action'] : ''
    if (!isDangerousAction(actionRaw))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const action: DangerousAction = actionRaw
    const permission: WorkspacePermission =
      ACTION_CONFIRMATION[action] === 'SPEND'
        ? 'customerLifecycle.spend'
        : 'customerLifecycle.message'
    const { repo } = await deps.access(c, permission)
    const resourceId = text(body['resourceId'], 80)
    const confirmation = body['confirmation']
    const idempotencyKey = c.req.header('idempotency-key') ?? ''
    if (
      !resourceId ||
      (confirmation !== 'SEND' && confirmation !== 'SPEND') ||
      !UUID.test(idempotencyKey)
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    if (confirmation !== ACTION_CONFIRMATION[action])
      throw new HttpError(400, 'CONFIRMATION_REQUIRED', 'errors.validation')
    const existing = await repo.customerLifecycle.findEffect(idempotencyKey)
    if (existing) {
      if (existing.resourceId !== resourceId || existing.action !== action)
        throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'errors.validation')
      return c.json(await presentStoredEffect(repo, existing))
    }
    const resource = await repo.customerLifecycle.getResource(resourceId)
    if (!resource) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    if (!actionsForKind(resource.kind).includes(action))
      throw new HttpError(400, 'MARKETING_RESOURCE_KIND_MISMATCH', 'errors.validation')
    const createdAt = at()
    const effectId = `eff_${randomUUID()}`
    const isEmail = action === 'marketing_email.send' || action === 'marketing_email.ab_start'
    const deliveries = isEmail
      ? await snapshotEmailDeliveries({
          contacts: deps.contacts,
          workspaceId: repo.workspaceId,
          audience: await repo.customerLifecycle.getEmailAudience(resource.id),
          resource,
          effectId,
          at: createdAt,
        })
      : []
    const auditId = await audit(
      repo,
      c.get('userId'),
      'lifecycle_effect_queued',
      resourceId,
      createdAt,
      {
        action,
        confirmation,
        idempotencyKey,
      },
    )
    const status = action === 'ads.audience_sync' ? 'not_configured' : 'queued'
    const effect = {
      id: effectId,
      resourceId,
      action,
      idempotencyKey,
      status,
      confirmation,
      actorId: c.get('userId'),
      auditId,
      providerEventId: null,
      createdAt,
    } as const
    const stored = isEmail ? await repo.customerLifecycle.enqueueEmail(effect, deliveries) : effect
    if (stored.action !== action || stored.resourceId !== resourceId)
      throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'errors.validation')
    if (!isEmail) await repo.customerLifecycle.saveEffect(effect)
    if (stored.id === effect.id && status === 'queued') {
      await repo.customerLifecycle.saveResource({
        ...resource,
        status: 'queued',
        updatedAt: createdAt,
      })
    }
    return c.json(await presentStoredEffect(repo, stored), 202)
  })

  app.post('/workspaces/:workspaceId/customer-lifecycle/portal-grants', async (c) => {
    const { repo } = await deps.access(c, 'customerLifecycle.message')
    const body = await jsonObject(c)
    const customerId = text(body['customerId'], 80)
    if (!customerId) throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const token = randomBytes(32).toString('base64url')
    const tokenHash = createHash('sha256').update(token).digest('hex')
    const row = {
      id: `prt_${randomUUID()}`,
      customerId,
      tokenHash,
      expiresAt: new Date(deps.now().getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    }
    await repo.customerLifecycle.savePortalGrant(row)
    await audit(repo, c.get('userId'), 'lifecycle_changed', row.id, at(), {
      kind: 'portal_grant',
      customerId,
    })
    return c.json({ token, expiresAt: row.expiresAt, customerId }, 201)
  })

  app.get('/portal/:token/articles', async (c) => {
    const token = c.req.param('token')
    const tokenHash = createHash('sha256').update(token).digest('hex')
    const grant = await deps.store.findLifecyclePortal(tokenHash)
    if (!grant || Date.parse(grant.expiresAt) <= deps.now().getTime())
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const repo = await deps.store.forWorkspace(grant.workspaceId)
    const articles = await repo.customerLifecycle.listPublishedArticles()
    return c.json({
      customerId: grant.customerId,
      articles: articles.map((article) => ({
        id: article.id,
        name: article.name,
        body: article.body,
        updatedAt: article.updatedAt,
      })),
    })
  })
}

async function presentStoredEffect(repo: WorkspaceRepository, effect: LifecycleEffect) {
  const events = await repo.customerLifecycle.listProviderEvents(effect.resourceId)
  const base = presentEffect(effect, events)
  if (effect.action !== 'marketing_email.send' && effect.action !== 'marketing_email.ab_start')
    return base
  const recipients = await repo.customerLifecycle.listEmailDeliveries(effect.id)
  const delivery = marketingDeliverySummary(recipients)
  return {
    ...base,
    effectId: effect.id,
    status: delivery.status,
    sent: base.ok && delivery.sent,
    delivery,
    recipients: recipients.map((row) => ({
      contactId: row.contactId,
      status: row.status,
      providerAcceptanceId: row.providerAcceptanceId,
      attempts: row.attempts,
      error: row.error,
    })),
  }
}

function presentEffect(
  effect: {
    status: 'queued' | 'accepted' | 'not_configured'
    action: DangerousAction
    auditId: string
    providerEventId: string | null
    actorId: string
    createdAt: string
    resourceId: string
    idempotencyKey: string
  },
  events: Parameters<typeof effectResult>[1],
) {
  const result = effectResult(
    {
      id: 'row',
      resourceId: effect.resourceId,
      action: effect.action,
      idempotencyKey: effect.idempotencyKey,
      status: effect.status,
      confirmation: ACTION_CONFIRMATION[effect.action],
      actorId: effect.actorId,
      auditId: effect.auditId,
      providerEventId: effect.providerEventId,
      createdAt: effect.createdAt,
    },
    events,
  )
  return {
    ok: result.ok,
    status: result.status,
    sent: result.sent,
    spendAuthorized: result.spendAuthorized,
    auditEvent: result.auditId
      ? {
          id: result.auditId,
          actorId: effect.actorId,
          at: effect.createdAt,
          action: effect.action,
          objectId: effect.resourceId,
          origin: 'user' as const,
          correlationId: effect.idempotencyKey,
        }
      : null,
  }
}

function resourceFromBody(
  kind: LifecycleResource['kind'],
  name: string,
  body: Record<string, unknown>,
  updatedAt: string,
): LifecycleResource {
  const budgetMinor = optionalInteger(body['budgetMinor'], 0, Number.MAX_SAFE_INTEGER)
  const currency = text(body['currency'], 3)
  if ((budgetMinor === null) !== (currency === null))
    throw new LifecycleValidationError('MONEY_INCOMPLETE')
  if (currency && !CURRENCY.test(currency)) throw new LifecycleValidationError('INVALID_CURRENCY')
  const formId = text(body['formId'], 80)
  if ((kind === 'form_automation' || kind === 'form_submission') && !formId)
    throw new LifecycleValidationError('FORM_ID_REQUIRED')
  const coverageBps = optionalInteger(body['coverageBps'], 0, 10_000)
  const periodStart = text(body['periodStart'], 40)
  const periodEnd = text(body['periodEnd'], 40)
  if (kind === 'intent_signal') {
    const source = text(body['source'], 80)
    if (!source || !periodStart || !periodEnd)
      throw new LifecycleValidationError('INTENT_INCOMPLETE')
    if (Number.isNaN(Date.parse(periodStart)) || Number.isNaN(Date.parse(periodEnd)))
      throw new LifecycleValidationError('INTENT_INCOMPLETE')
  }
  const publish = body['publishState']
  const publishState =
    publish === 'published' || publish === 'draft' ? publish : kind === 'article' ? 'draft' : null
  return {
    id: `res_${randomUUID()}`,
    kind,
    name,
    status: defaultResourceStatus(kind),
    updatedAt,
    formId,
    parentId: text(body['parentId'], 80),
    variantKey: text(body['variantKey'], 40),
    goal: text(body['goal'], 200),
    budgetMinor,
    currency,
    channel: text(body['channel'], 40),
    skill: text(body['skill'], 80),
    capacity: optionalInteger(body['capacity'], 0, 10_000),
    durationSeconds: optionalInteger(body['durationSeconds'], 1, 31_536_000),
    body: text(body['body'], 8000),
    tokens: stringList(body['tokens']),
    assets: stringList(body['assets']),
    periodStart,
    periodEnd,
    coverageBps,
    source: text(body['source'], 80),
    publishState,
  }
}

async function presentResource(repo: WorkspaceRepository, resource: LifecycleResource) {
  const events = await repo.customerLifecycle.listProviderEvents(resource.id)
  const audience = await repo.customerLifecycle.getEmailAudience(resource.id)
  return {
    ...resource,
    spentMinor: budgetSpent(events, resource.currency),
    actions: actionsForKind(resource.kind),
    metrics: {
      spentMinor: budgetSpent(events, resource.currency),
      intendedRecipients: audience?.contactIds.length ?? null,
      sentCount: null,
      score: null,
    },
  }
}

async function listed(
  repo: WorkspaceRepository,
  area: LifecycleArea,
  now: string,
): Promise<ListedRow[]> {
  const life = repo.customerLifecycle
  const rows: ListedRow[] = []
  if (area === 'marketing') {
    const segments = await life.listSegments()
    const subjects = await life.listSubjects()
    for (const segment of segments) {
      if (segment.mode === 'dynamic')
        await life.replaceMembers(segment.id, dynamicMembers(segment, subjects, now))
      const members = await life.listMembers(segment.id)
      rows.push({
        id: segment.id,
        kind: 'segment',
        name: segment.name,
        status: segment.mode,
        updatedAt: segment.updatedAt,
        metrics: { matched: members.length },
        actions: [],
      })
    }
  }
  const resources = await life.listResources()
  for (const resource of resources) {
    const inArea =
      area === 'service'
        ? resource.kind === 'article' || resource.kind === 'agent' || resource.kind === 'sla_policy'
        : resource.kind !== 'article' && resource.kind !== 'agent' && resource.kind !== 'sla_policy'
    if (!inArea) continue
    const events = await life.listProviderEvents(resource.id)
    const audience = await life.getEmailAudience(resource.id)
    rows.push({
      id: resource.id,
      kind: resource.kind,
      name: resource.name,
      status: resource.status,
      updatedAt: resource.updatedAt,
      metrics: {
        spentMinor: budgetSpent(events, resource.currency),
        intendedRecipients: audience?.contactIds.length ?? null,
        sentCount: null,
        coverageBps: resource.coverageBps,
      },
      actions: actionsForKind(resource.kind),
    })
  }
  if (area === 'service') {
    for (const ticket of await life.listTickets()) {
      const breached = ticket.dueAt
        ? Date.parse(now) > Date.parse(ticket.dueAt) && !ticket.closedAt
        : null
      rows.push({
        id: ticket.id,
        kind: 'ticket',
        name: ticket.subject,
        status: ticket.status,
        updatedAt: ticket.openedAt,
        metrics: { breached: breached === null ? null : breached ? 1 : 0 },
        actions: [],
      })
    }
    for (const item of await life.listFeedback()) {
      rows.push({
        id: item.id,
        kind: 'feedback',
        name: item.kind,
        status: 'recorded',
        updatedAt: item.respondedAt,
        metrics: { score: item.score },
        actions:
          item.kind === 'nps'
            ? ['feedback.nps_send']
            : item.kind === 'csat'
              ? ['feedback.csat_send']
              : [],
      })
    }
    const health = await life.listHealth()
    for (const factor of health) {
      rows.push({
        id: factor.id,
        kind: 'health_factor',
        name: factor.factor,
        status: 'recorded',
        updatedAt: factor.recordedAt,
        metrics: {
          weight: factor.weight,
          score: healthFromFactors(health.filter((item) => item.subjectId === factor.subjectId)),
        },
        actions: [],
      })
    }
  }
  return rows
}
