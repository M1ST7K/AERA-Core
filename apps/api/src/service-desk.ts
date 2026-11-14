import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type {
  ServiceDeskStore,
  StoredTicket,
  StoredTicketEvent,
  TicketPatch,
  TicketSort,
} from '@aera/db'
import {
  businessMinutesBetween,
  DEFAULT_SERVICE_TOPICS,
  DEFAULT_SLA_TARGETS,
  medianMinutes,
  parseBusinessHours,
  parseServiceTopics,
  RESOLVED_TICKET_STATUSES,
  serviceSlaReport,
  SLA_MAX_MINUTES,
  SLA_PAUSE_STATUSES,
  slaClock,
  slaDeadlines,
  TICKET_CHANNELS,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  topicFromCatalog,
  topicMatchingTags,
  workspaceRoleHasPermission,
  type ServiceTopic,
  type SlaPolicy,
  type SlaTargets,
  type TicketChannel,
  type TicketPriority,
  type TicketStatus,
  type WorkspacePermission,
  type WorkspaceRole,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'
import type { ProfileDirectory } from './team'

export type ServiceDeskRouteDeps = {
  auth: AuthService
  store: TenantStore
  profiles: Pick<ProfileDirectory, 'getUser'>
  desk: ServiceDeskStore
  now?: () => Date
  /**
   * Optional Cloud.ru classifier. Missing means auto-tags stay empty (no invented topic).
   * Failures must not fail ticket creation.
   */
  classifyTopic?: (input: {
    workspaceId: string
    ticketId: string
    subject: string
    description: string
    catalog: readonly ServiceTopic[]
  }) => Promise<ServiceTopic | null>
  /**
   * Called after a person solves a ticket (CSAT on solve). Failures are logged and never
   * fail the status change.
   */
  onSolved?: (input: {
    workspaceId: string
    ticket: StoredTicket
    actorId: string
  }) => Promise<{ token: string; expiresAt: string } | null>
}

type Access = { workspaceId: string; actorId: string; role: WorkspaceRole; timeZone: string }

const REPORT_DAYS = [7, 30, 90] as const
const REPORT_MAX_TICKETS = 5000

const SUMMARY_WINDOW_DAYS = 30
const MAX_PAGE = 100
const SORTS: readonly TicketSort[] = ['updated_desc', 'created_desc', 'due_asc']

const invalid = (field: string, code = 'INVALID'): never => {
  throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [field]: code })
}
const forbidden = (): never => {
  throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
}
const ticketMissing = () => new HttpError(404, 'TICKET_NOT_FOUND', 'errors.notFound')

function text(
  body: Record<string, unknown>,
  key: string,
  options: { max: number; required?: boolean; multiline?: boolean },
): string | undefined {
  const value = body[key]
  if (value === undefined) return options.required ? invalid(key, 'REQUIRED') : undefined
  if (typeof value !== 'string') return invalid(key)
  const trimmed = options.multiline ? value.trim() : value.replace(/\s+/g, ' ').trim()
  if (!trimmed) return options.required ? invalid(key, 'REQUIRED') : ''
  if (trimmed.length > options.max) return invalid(key, 'TOO_LONG')
  return trimmed
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) return invalid(field)
  return value as T
}

function tagsField(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 10) return invalid('tags')
  const tags = value.map((tag) => {
    if (typeof tag !== 'string') return invalid('tags')
    const trimmed = tag.replace(/\s+/g, ' ').trim()
    if (!trimmed || trimmed.length > 40) return invalid('tags')
    return trimmed
  })
  return [...new Set(tags)]
}

function versionField(body: Record<string, unknown>): number {
  const version = body['version']
  if (!Number.isInteger(version) || (version as number) < 1) return invalid('version', 'REQUIRED')
  return version as number
}

function listParam<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  field: string,
) {
  if (!raw) return undefined
  return raw.split(',').map((item) => oneOf(item.trim(), allowed, field))
}

export function parseSlaTargets(value: unknown): SlaTargets {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('targets')
  const source = value as Record<string, unknown>
  const targets = {} as SlaTargets
  for (const priority of TICKET_PRIORITIES) {
    const target = source[priority]
    if (!target || typeof target !== 'object') return invalid(`targets.${priority}`, 'REQUIRED')
    const { firstResponseMinutes, resolutionMinutes } = target as Record<string, unknown>
    const minutes = (raw: unknown, field: string) => {
      if (!Number.isInteger(raw) || (raw as number) < 1 || (raw as number) > SLA_MAX_MINUTES)
        return invalid(field)
      return raw as number
    }
    const first = minutes(firstResponseMinutes, `targets.${priority}.firstResponseMinutes`)
    const resolution = minutes(resolutionMinutes, `targets.${priority}.resolutionMinutes`)
    if (resolution < first)
      invalid(`targets.${priority}.resolutionMinutes`, 'BEFORE_FIRST_RESPONSE')
    targets[priority] = { firstResponseMinutes: first, resolutionMinutes: resolution }
  }
  return targets
}

function hoursField(value: unknown): SlaPolicy['hours'] {
  if (value === null) return null
  return parseBusinessHours(value) ?? invalid('hours')
}

function policyDto(policy: SlaPolicy) {
  return {
    id: policy.id,
    name: policy.name,
    isDefault: policy.isDefault,
    targets: policy.targets,
    hours: policy.hours ?? ('calendar' as const),
    pausesOnPending: policy.pauseOnPending,
    createdAt: policy.createdAt,
    updatedAt: policy.updatedAt,
    version: policy.version,
  }
}

/** Status side effects: solving and closing stop the clock, reopening restarts it. */
function statusPatch(ticket: StoredTicket, status: TicketStatus, at: string): TicketPatch {
  if (status === ticket.status) return {}
  if (status === 'solved') return { status, solvedAt: ticket.solvedAt ?? at, closedAt: null }
  if (status === 'closed') return { status, solvedAt: ticket.solvedAt ?? at, closedAt: at }
  return { status, solvedAt: null, closedAt: null }
}

export function registerServiceDeskRoutes(app: Hono<Env>, deps: ServiceDeskRouteDeps): void {
  const now = deps.now ?? (() => new Date())
  const base = '/workspaces/:workspaceId/service'

  const access = async (c: Context<Env>, permission: WorkspacePermission): Promise<Access> => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission)) forbidden()
    const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return {
      workspaceId,
      actorId: userId,
      role: membership.role,
      timeZone: workspace.timezone || 'UTC',
    }
  }

  const canManage = (actor: Access) => workspaceRoleHasPermission(actor.role, 'service.manage')

  const catalogOf = async (workspaceId: string): Promise<ServiceTopic[]> =>
    (await deps.desk.getTopicCatalog(workspaceId)) ?? [...DEFAULT_SERVICE_TOPICS]

  const topicsDto = async (workspaceId: string) => {
    const stored = await deps.desk.getTopicCatalog(workspaceId)
    return {
      source: stored ? ('workspace' as const) : ('default' as const),
      items: stored ?? [...DEFAULT_SERVICE_TOPICS],
    }
  }

  /** Without service.manage a person works only on their own or unassigned tickets. */
  const assertCanWork = (actor: Access, ticket: StoredTicket) => {
    if (canManage(actor)) return
    if (ticket.assigneeUserId !== null && ticket.assigneeUserId !== actor.actorId) forbidden()
  }

  const assigneeField = async (actor: Access, value: unknown): Promise<string | null> => {
    if (value === null) return null
    if (typeof value !== 'string' || value.length > 120) return invalid('assigneeUserId')
    if (!canManage(actor) && value !== actor.actorId) forbidden()
    const membership = (await deps.store.listMemberships(value)).find(
      (item) => item.workspaceId === actor.workspaceId && item.status === 'active',
    )
    if (!membership || !workspaceRoleHasPermission(membership.role, 'service.work'))
      return invalid('assigneeUserId', 'NOT_A_MEMBER')
    return value
  }

  const people = () => {
    const cache = new Map<string, Promise<{ userId: string; displayName: string } | null>>()
    return (userId: string | null) => {
      if (!userId) return Promise.resolve(null)
      let found = cache.get(userId)
      if (!found) {
        found = deps.profiles
          .getUser(userId)
          .then((user) => (user ? { userId, displayName: user.displayName } : null))
        cache.set(userId, found)
      }
      return found
    }
  }

  const ticketDto = async (
    ticket: StoredTicket,
    person: ReturnType<typeof people>,
    policies: Map<string, SlaPolicy | undefined>,
    at: Date,
  ) => {
    if (ticket.slaPolicyId && !policies.has(ticket.slaPolicyId))
      policies.set(
        ticket.slaPolicyId,
        await deps.desk.getPolicy(ticket.workspaceId, ticket.slaPolicyId),
      )
    const policy = ticket.slaPolicyId ? policies.get(ticket.slaPolicyId) : undefined
    const sla =
      ticket.firstResponseDueAt && ticket.resolutionDueAt
        ? {
            policyId: ticket.slaPolicyId,
            policyName: policy?.name ?? null,
            firstResponse: slaClock(
              ticket.createdAt,
              ticket.firstResponseDueAt,
              ticket.firstRespondedAt,
              at,
              ticket.slaPausedAt,
            ),
            resolution: slaClock(
              ticket.createdAt,
              ticket.resolutionDueAt,
              ticket.solvedAt ?? ticket.closedAt,
              at,
              ticket.slaPausedAt,
            ),
            pausedAt: ticket.slaPausedAt,
            pausedMinutes: ticket.slaPausedMinutes,
            businessHours: policy ? policy.hours !== null : false,
          }
        : null
    return {
      id: ticket.id,
      number: ticket.number,
      subject: ticket.subject,
      description: ticket.description,
      status: ticket.status,
      priority: ticket.priority,
      channel: ticket.channel,
      assignee: await person(ticket.assigneeUserId),
      contactId: ticket.contactId,
      companyId: ticket.companyId,
      sourceFormId: ticket.sourceFormId,
      tags: ticket.tags,
      tagsOrigin: ticket.tagsOrigin,
      topicId: ticket.topicId,
      sla,
      firstRespondedAt: ticket.firstRespondedAt,
      solvedAt: ticket.solvedAt,
      closedAt: ticket.closedAt,
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      createdBy: await person(ticket.createdBy),
      version: ticket.version,
    }
  }

  const eventDto = async (event: StoredTicketEvent, person: ReturnType<typeof people>) => ({
    id: event.id,
    kind: event.kind,
    actor: await person(event.actorId),
    origin: event.origin,
    body: event.body,
    data: event.data,
    at: event.at,
  })

  const event = (
    actor: Access,
    ticketId: string,
    kind: StoredTicketEvent['kind'],
    at: string,
    data: StoredTicketEvent['data'] = {},
    body: string | null = null,
    origin: StoredTicketEvent['origin'] = 'user',
  ): StoredTicketEvent => ({
    id: `tke_${randomUUID()}`,
    workspaceId: actor.workspaceId,
    ticketId,
    kind,
    actorId: origin === 'ai' ? null : actor.actorId,
    origin,
    correlationId: null,
    body,
    data,
    at,
  })

  const defaultPolicy = async (workspaceId: string) =>
    (await deps.desk.listPolicies(workspaceId)).find((policy) => policy.isDefault)

  /**
   * Status and priority side effects on the SLA clock: entering «Ждём клиента» / «Отложено»
   * pauses it when the policy says so, leaving resumes it and moves both deadlines by the
   * business minutes it stood still. A first response already given keeps its deadline.
   */
  const clockPatch = (
    actor: Access,
    ticket: StoredTicket,
    policy: SlaPolicy | undefined,
    next: { status: TicketStatus; priority: TicketPriority },
    at: string,
  ): TicketPatch => {
    if (!policy) return {}
    const patch: TicketPatch = {}
    let pausedMinutes = ticket.slaPausedMinutes
    const pausing =
      policy.pauseOnPending &&
      SLA_PAUSE_STATUSES.includes(next.status) &&
      !RESOLVED_TICKET_STATUSES.includes(next.status)
    if (ticket.slaPausedAt && !pausing) {
      const from = Date.parse(ticket.slaPausedAt)
      const to = Date.parse(at)
      pausedMinutes += policy.hours
        ? businessMinutesBetween(from, to, policy.hours, actor.timeZone)
        : Math.max(0, Math.round((to - from) / 60_000))
      patch.slaPausedAt = null
      patch.slaPausedMinutes = pausedMinutes
    } else if (!ticket.slaPausedAt && pausing) {
      patch.slaPausedAt = at
    }
    const resumed = patch.slaPausedAt === null
    if (!resumed && next.priority === ticket.priority) return patch
    const due = slaDeadlines({
      createdAt: ticket.createdAt,
      target: policy.targets[next.priority],
      hours: policy.hours,
      timeZone: actor.timeZone,
      pausedMinutes,
    })
    patch.resolutionDueAt = due.resolutionDueAt
    if (!ticket.firstRespondedAt) patch.firstResponseDueAt = due.firstResponseDueAt
    return patch
  }

  const conflict = async (ticket: StoredTicket) => {
    const dto = await ticketDto(ticket, people(), new Map(), now())
    return new HttpError(409, 'VERSION_CONFLICT', 'errors.versionConflict', {
      version: String(dto.version),
    })
  }

  app.get(`${base}/topics`, async (c) => {
    const actor = await access(c, 'service.read')
    return c.json(await topicsDto(actor.workspaceId))
  })

  app.put(`${base}/topics`, async (c) => {
    const actor = await access(c, 'service.manage')
    const body = await jsonObject(c)
    if (body['topics'] === null) {
      await deps.desk.setTopicCatalog(actor.workspaceId, null, now().toISOString())
      return c.json(await topicsDto(actor.workspaceId))
    }
    const parsed = parseServiceTopics(body['topics'])
    if (!('topics' in parsed)) return invalid(parsed.field, parsed.code)
    await deps.desk.setTopicCatalog(actor.workspaceId, parsed.topics, now().toISOString())
    return c.json(await topicsDto(actor.workspaceId))
  })

  // Tickets

  app.get(`${base}/tickets`, async (c) => {
    const actor = await access(c, 'service.read')
    const query = c.req.query()
    const limitRaw = query['limit'] ? Number(query['limit']) : 50
    if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > MAX_PAGE) invalid('limit')
    const assigneeRaw = query['assignee']
    const assignee =
      assigneeRaw === 'me' ? actor.actorId : assigneeRaw ? assigneeRaw.slice(0, 120) : undefined
    const sla = query['sla']
      ? oneOf(query['sla'], ['breached', 'at_risk'] as const, 'sla')
      : undefined
    const sort = query['sort'] ? oneOf(query['sort'], SORTS, 'sort') : 'updated_desc'
    const statuses = listParam(query['status'], TICKET_STATUSES, 'status')
    const priorities = listParam(query['priority'], TICKET_PRIORITIES, 'priority')
    const q = query['q']?.trim().slice(0, 200)
    const at = now()
    const page = await deps.desk.listTickets(actor.workspaceId, {
      sort,
      limit: limitRaw,
      now: at.toISOString(),
      ...(statuses ? { statuses } : {}),
      ...(priorities ? { priorities } : {}),
      ...(assignee ? { assignee } : {}),
      ...(sla ? { sla } : {}),
      ...(q ? { q } : {}),
      ...(query['cursor'] ? { cursor: query['cursor'] } : {}),
    })
    const person = people()
    const policies = new Map<string, SlaPolicy | undefined>()
    const items = []
    for (const ticket of page.items) items.push(await ticketDto(ticket, person, policies, at))
    return c.json({ items, nextCursor: page.nextCursor })
  })

  app.get(`${base}/summary`, async (c) => {
    const actor = await access(c, 'service.read')
    const at = now()
    const since = new Date(at.getTime() - SUMMARY_WINDOW_DAYS * 86_400_000).toISOString()
    const [counts, responses, policy] = await Promise.all([
      deps.desk.countTickets(actor.workspaceId, at.toISOString()),
      deps.desk.firstResponseMinutes(actor.workspaceId, since),
      defaultPolicy(actor.workspaceId),
    ])
    return c.json({
      ...counts,
      medianFirstResponseMinutes: medianMinutes(responses),
      sampleSize: responses.length,
      window: { days: SUMMARY_WINDOW_DAYS, from: since, to: at.toISOString() },
      slaConfigured: policy !== undefined,
      computedAt: at.toISOString(),
    })
  })

  app.post(`${base}/tickets`, async (c) => {
    const actor = await access(c, 'service.work')
    const idempotencyKey = c.req.header('idempotency-key')?.trim() || null
    if (idempotencyKey && idempotencyKey.length > 100) invalid('Idempotency-Key')
    const body = await jsonObject(c)
    const subject = text(body, 'subject', { max: 200, required: true })!
    const description = text(body, 'description', { max: 10_000, multiline: true }) ?? ''
    const priority: TicketPriority =
      body['priority'] === undefined
        ? 'normal'
        : oneOf(body['priority'], TICKET_PRIORITIES, 'priority')
    const channel: TicketChannel =
      body['channel'] === undefined ? 'manual' : oneOf(body['channel'], TICKET_CHANNELS, 'channel')
    const assigneeUserId =
      body['assigneeUserId'] === undefined
        ? null
        : await assigneeField(actor, body['assigneeUserId'])
    const tags = body['tags'] === undefined ? [] : tagsField(body['tags'])
    const at = now().toISOString()
    const policy = await defaultPolicy(actor.workspaceId)
    const catalog = await catalogOf(actor.workspaceId)
    const matched = topicMatchingTags(catalog, tags)
    const atCreate = {
      tagsOrigin: tags.length ? ('user' as const) : null,
      topicId: matched?.id ?? null,
    }
    const target = policy?.targets[priority]
    const due =
      policy && target
        ? slaDeadlines({
            createdAt: at,
            target,
            hours: policy.hours,
            timeZone: actor.timeZone,
            pausedMinutes: 0,
          })
        : null
    const id = `tkt_${randomUUID()}`
    const { ticket, created } = await deps.desk.createTicket(
      {
        id,
        workspaceId: actor.workspaceId,
        subject,
        description,
        status: assigneeUserId ? 'open' : 'new',
        priority,
        channel,
        assigneeUserId,
        contactId: null,
        companyId: null,
        sourceFormId: null,
        tags,
        ...atCreate,
        slaPolicyId: policy?.id ?? null,
        firstResponseDueAt: due?.firstResponseDueAt ?? null,
        resolutionDueAt: due?.resolutionDueAt ?? null,
        firstRespondedAt: null,
        solvedAt: null,
        closedAt: null,
        slaPausedAt: null,
        slaPausedMinutes: 0,
        createdBy: actor.actorId,
        createdAt: at,
        updatedAt: at,
      },
      event(actor, id, 'created', at, { priority, channel, assigneeUserId }),
      idempotencyKey,
    )
    let tagged = ticket
    if (created && tags.length === 0 && deps.classifyTopic) {
      try {
        const topic = topicFromCatalog(
          catalog,
          (
            await deps.classifyTopic({
              workspaceId: actor.workspaceId,
              ticketId: ticket.id,
              subject,
              description,
              catalog,
            })
          )?.id,
        )
        if (topic) {
          const taggedAt = now().toISOString()
          const result = await deps.desk.updateTicket(
            actor.workspaceId,
            ticket.id,
            ticket.version,
            { tags: [topic.label], tagsOrigin: 'ai', topicId: topic.id },
            [
              event(
                actor,
                ticket.id,
                'updated',
                taggedAt,
                { field: 'tags', before: '', after: topic.label },
                null,
                'ai',
              ),
            ],
            taggedAt,
          )
          if (result.kind === 'ok') tagged = result.ticket
        }
      } catch (error) {
        console.error(
          '[service-desk] topic classify failed:',
          error instanceof Error ? error.message : 'unknown',
        )
      }
    }
    return c.json(
      { ticket: await ticketDto(tagged, people(), new Map(), now()) },
      created ? 201 : 200,
    )
  })

  app.get(`${base}/tickets/:ticketId`, async (c) => {
    const actor = await access(c, 'service.read')
    const ticket = await deps.desk.getTicket(actor.workspaceId, c.req.param('ticketId'))
    if (!ticket) throw ticketMissing()
    const person = people()
    const events = await deps.desk.listEvents(actor.workspaceId, ticket.id)
    return c.json({
      ticket: await ticketDto(ticket, person, new Map(), now()),
      events: await Promise.all(events.map((item) => eventDto(item, person))),
      permissions: {
        canWork:
          workspaceRoleHasPermission(actor.role, 'service.work') &&
          (canManage(actor) ||
            ticket.assigneeUserId === null ||
            ticket.assigneeUserId === actor.actorId),
        canAssignOthers: canManage(actor),
      },
    })
  })

  app.patch(`${base}/tickets/:ticketId`, async (c) => {
    const actor = await access(c, 'service.work')
    const body = await jsonObject(c)
    const version = versionField(body)
    const ticket = await deps.desk.getTicket(actor.workspaceId, c.req.param('ticketId'))
    if (!ticket) throw ticketMissing()
    assertCanWork(actor, ticket)
    for (const key of Object.keys(body))
      if (!['version', 'subject', 'status', 'priority', 'assigneeUserId', 'tags'].includes(key))
        invalid(key, 'UNSUPPORTED')

    const at = now().toISOString()
    const patch: TicketPatch = {}
    const events: StoredTicketEvent[] = []
    const subject = text(body, 'subject', { max: 200 })
    if (subject === '') invalid('subject', 'REQUIRED')
    if (subject !== undefined && subject !== ticket.subject) {
      patch.subject = subject
      events.push(
        event(actor, ticket.id, 'updated', at, {
          field: 'subject',
          before: ticket.subject,
          after: subject,
        }),
      )
    }
    if (body['status'] !== undefined) {
      const status = oneOf(body['status'], TICKET_STATUSES, 'status')
      if (ticket.status === 'closed' && status !== 'closed' && !canManage(actor)) forbidden()
      if (status !== ticket.status) {
        Object.assign(patch, statusPatch(ticket, status, at))
        events.push(
          event(actor, ticket.id, 'status_changed', at, { before: ticket.status, after: status }),
        )
      }
    }
    if (body['priority'] !== undefined) {
      const priority = oneOf(body['priority'], TICKET_PRIORITIES, 'priority')
      if (priority !== ticket.priority) {
        patch.priority = priority
        events.push(
          event(actor, ticket.id, 'priority_changed', at, {
            before: ticket.priority,
            after: priority,
          }),
        )
      }
    }
    if (body['assigneeUserId'] !== undefined) {
      const assigneeUserId = await assigneeField(actor, body['assigneeUserId'])
      if (assigneeUserId !== ticket.assigneeUserId) {
        patch.assigneeUserId = assigneeUserId
        if (assigneeUserId && ticket.status === 'new' && patch.status === undefined)
          patch.status = 'open'
        events.push(
          event(actor, ticket.id, 'assigned', at, {
            before: ticket.assigneeUserId,
            after: assigneeUserId,
          }),
        )
      }
    }
    if (body['tags'] !== undefined) {
      const tags = tagsField(body['tags'])
      if (tags.join('\n') !== ticket.tags.join('\n')) {
        const catalog = await catalogOf(actor.workspaceId)
        const matched = topicMatchingTags(catalog, tags)
        patch.tags = tags
        patch.tagsOrigin = tags.length ? 'user' : null
        patch.topicId = matched?.id ?? null
        events.push(
          event(actor, ticket.id, 'updated', at, {
            field: 'tags',
            before: ticket.tags.join(', '),
            after: tags.join(', '),
          }),
        )
      }
    }
    if (patch.status !== undefined || patch.priority !== undefined) {
      // The deadlines follow the new priority, counted from when the ticket arrived.
      const policy = ticket.slaPolicyId
        ? await deps.desk.getPolicy(actor.workspaceId, ticket.slaPolicyId)
        : undefined
      Object.assign(
        patch,
        clockPatch(
          actor,
          ticket,
          policy,
          { status: patch.status ?? ticket.status, priority: patch.priority ?? ticket.priority },
          at,
        ),
      )
    }
    if (!events.length) {
      if (version !== ticket.version) throw await conflict(ticket)
      return c.json({ ticket: await ticketDto(ticket, people(), new Map(), now()) })
    }
    const result = await deps.desk.updateTicket(
      actor.workspaceId,
      ticket.id,
      version,
      patch,
      events,
      at,
    )
    if (result.kind === 'missing') throw ticketMissing()
    if (result.kind === 'conflict') throw await conflict(result.ticket)
    let csatLink: { token: string; expiresAt: string } | null = null
    if (
      deps.onSolved &&
      result.ticket.status === 'solved' &&
      !RESOLVED_TICKET_STATUSES.includes(ticket.status)
    ) {
      try {
        csatLink = await deps.onSolved({
          workspaceId: actor.workspaceId,
          ticket: result.ticket,
          actorId: actor.actorId,
        })
      } catch (error) {
        console.error(
          '[service-desk] on-solved hook failed:',
          error instanceof Error ? error.message : 'unknown',
        )
      }
    }
    return c.json({
      ticket: await ticketDto(result.ticket, people(), new Map(), now()),
      ...(csatLink ? { csatLink } : {}),
    })
  })

  app.post(`${base}/tickets/:ticketId/events`, async (c) => {
    const actor = await access(c, 'service.work')
    const body = await jsonObject(c)
    const kind = oneOf(body['kind'], ['comment', 'response_logged'] as const, 'kind')
    const note = text(body, 'body', { max: 10_000, required: true, multiline: true })!
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const ticket = await deps.desk.getTicket(actor.workspaceId, c.req.param('ticketId'))
      if (!ticket) throw ticketMissing()
      if (kind === 'response_logged') assertCanWork(actor, ticket)
      const at = now().toISOString()
      const entry = event(actor, ticket.id, kind, at, {}, note)
      const patch: TicketPatch =
        kind === 'response_logged' && !ticket.firstRespondedAt ? { firstRespondedAt: at } : {}
      if (kind === 'response_logged' && ticket.status === 'new') patch.status = 'open'
      const result = await deps.desk.updateTicket(
        actor.workspaceId,
        ticket.id,
        ticket.version,
        patch,
        [entry],
        at,
      )
      if (result.kind === 'missing') throw ticketMissing()
      // A comment never conflicts with a field edit: re-read and append again.
      if (result.kind === 'conflict') continue
      const person = people()
      return c.json(
        {
          event: await eventDto(entry, person),
          ticket: await ticketDto(result.ticket, person, new Map(), now()),
        },
        201,
      )
    }
    throw new HttpError(409, 'VERSION_CONFLICT', 'errors.versionConflict')
  })

  // SLA policies

  app.get(`${base}/sla-policies`, async (c) => {
    const actor = await access(c, 'service.read')
    const policies = await deps.desk.listPolicies(actor.workspaceId)
    return c.json({
      items: policies.map(policyDto),
      suggestedTargets: DEFAULT_SLA_TARGETS,
      suggestedHours: { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 18 },
      timeZone: actor.timeZone,
      limitations: [],
    })
  })

  app.post(`${base}/sla-policies`, async (c) => {
    const actor = await access(c, 'service.manage')
    const body = await jsonObject(c)
    const name = text(body, 'name', { max: 80, required: true })!
    const targets = parseSlaTargets(body['targets'])
    const hours = body['hours'] === undefined ? null : hoursField(body['hours'])
    if (body['pauseOnPending'] !== undefined && typeof body['pauseOnPending'] !== 'boolean')
      invalid('pauseOnPending')
    const pauseOnPending = body['pauseOnPending'] === true
    const existing = await deps.desk.listPolicies(actor.workspaceId)
    if (existing.length >= 20) throw new HttpError(409, 'LIMIT_REACHED', 'errors.validation')
    const isDefault =
      body['isDefault'] === undefined
        ? !existing.some((p) => p.isDefault)
        : body['isDefault'] === true
    const at = now().toISOString()
    const policy = await deps.desk.createPolicy({
      id: `sla_${randomUUID()}`,
      workspaceId: actor.workspaceId,
      name,
      isDefault,
      targets,
      hours,
      pauseOnPending,
      createdAt: at,
      updatedAt: at,
    })
    return c.json({ policy: policyDto(policy) }, 201)
  })

  app.patch(`${base}/sla-policies/:policyId`, async (c) => {
    const actor = await access(c, 'service.manage')
    const body = await jsonObject(c)
    const version = versionField(body)
    const name = text(body, 'name', { max: 80 })
    if (name === '') invalid('name', 'REQUIRED')
    const targets = body['targets'] === undefined ? undefined : parseSlaTargets(body['targets'])
    if (body['isDefault'] !== undefined && body['isDefault'] !== true) invalid('isDefault')
    const hours = body['hours'] === undefined ? undefined : hoursField(body['hours'])
    if (body['pauseOnPending'] !== undefined && typeof body['pauseOnPending'] !== 'boolean')
      invalid('pauseOnPending')
    const result = await deps.desk.updatePolicy(
      actor.workspaceId,
      c.req.param('policyId'),
      version,
      {
        ...(name ? { name } : {}),
        ...(targets ? { targets } : {}),
        ...(body['isDefault'] === true ? { isDefault: true } : {}),
        ...(hours !== undefined ? { hours } : {}),
        ...(typeof body['pauseOnPending'] === 'boolean'
          ? { pauseOnPending: body['pauseOnPending'] }
          : {}),
      },
      now().toISOString(),
    )
    if (result.kind === 'missing')
      throw new HttpError(404, 'SLA_POLICY_NOT_FOUND', 'errors.notFound')
    if (result.kind === 'conflict')
      throw new HttpError(409, 'VERSION_CONFLICT', 'errors.versionConflict', {
        version: String(result.policy.version),
      })
    return c.json({ policy: policyDto(result.policy) })
  })

  // Reports

  app.get(`${base}/reports/sla`, async (c) => {
    const actor = await access(c, 'service.read')
    const daysRaw = Number(c.req.query('days') ?? 30)
    const days = (REPORT_DAYS as readonly number[]).includes(daysRaw) ? daysRaw : invalid('days')
    const at = now()
    const since = new Date(at.getTime() - days * 86_400_000).toISOString()
    const [tickets, policy] = await Promise.all([
      deps.desk.listTicketsCreatedSince(actor.workspaceId, since, REPORT_MAX_TICKETS + 1),
      defaultPolicy(actor.workspaceId),
    ])
    const hours = policy?.hours ?? null
    const report = serviceSlaReport({
      tickets: tickets.slice(0, REPORT_MAX_TICKETS),
      now: at,
      days,
      timeZone: actor.timeZone,
      ...(hours
        ? {
            minutesBetween: (from: number, to: number) =>
              businessMinutesBetween(from, to, hours, actor.timeZone),
          }
        : {}),
    })
    const person = people()
    return c.json({
      ...report,
      byAssignee: await Promise.all(
        report.byAssignee.map(async (row) => ({
          ...row,
          assignee: await person(row.assigneeUserId),
        })),
      ),
      truncated: tickets.length > REPORT_MAX_TICKETS,
      businessHours: hours,
      timeZone: actor.timeZone,
      slaConfigured: policy !== undefined,
      computedAt: at.toISOString(),
    })
  })
}
