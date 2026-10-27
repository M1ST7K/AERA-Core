import { createHash, randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import {
  AutomationError,
  pageQuery,
  type AutomationAudit,
  type AutomationService,
  type OutboxFilter,
  type RunFilter,
} from '@aera/db'
import { formInstall, workspaceRoleHasPermission, type WorkspacePermission } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { cors } from 'hono/cors'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { RateLimiter } from './rate-limit'

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/

export type AutomationRouteDeps = {
  auth: AuthService
  store: TenantStore
  service: AutomationService
  now?: () => Date
  isFrozen?: (workspaceId: string) => Promise<boolean>
}

function hashBody(body: unknown) {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex')
}

function idempotency(c: Context<Env>, body: unknown) {
  const key = c.req.header('idempotency-key')?.trim() ?? ''
  if (!key) return { key: null, hash: null }
  if (!IDEMPOTENCY_KEY.test(key))
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
      idempotencyKey: 'INVALID',
    })
  return { key, hash: hashBody(body) }
}

/** Audit actor for runs the unattended resume scheduler executed. */
export const AUTOMATION_SCHEDULER_ACTOR = 'system:automation-scheduler'

export async function writeAutomationAudits(
  store: TenantStore,
  workspaceId: string,
  actorId: string,
  audits: readonly AutomationAudit[],
  at: string,
) {
  if (audits.length === 0) return
  const repo = await store.forWorkspace(workspaceId)
  for (const item of audits) {
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId,
      action: item.action,
      targetType: item.targetType,
      targetId: item.targetId,
      at,
      details: item.details,
    })
  }
}

const RUN_STATUSES = ['waiting', 'succeeded', 'failed'] as const
const RUN_ORIGINS = ['user', 'workflow', 'integration', 'system', 'ai'] as const
const OUTBOX_STATUSES = ['pending', 'retrying', 'succeeded', 'failed'] as const
const OUTBOX_KINDS = ['webhook', 'email', 'message'] as const
const ID = /^[A-Za-z0-9_:.-]{1,120}$/

function queryValue<T extends string>(
  c: Context<Env>,
  name: string,
  allowed: readonly T[] | RegExp,
): T | undefined {
  const value = c.req.query(name)
  if (value === undefined || value === '') return undefined
  const ok = Array.isArray(allowed)
    ? (allowed as readonly string[]).includes(value)
    : (allowed as RegExp).test(value)
  if (!ok) throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [name]: 'INVALID' })
  return value as T
}

function runFilter(c: Context<Env>): RunFilter {
  const workflowId = queryValue(c, 'workflowId', ID)
  const status = queryValue(c, 'status', RUN_STATUSES)
  const origin = queryValue(c, 'origin', RUN_ORIGINS)
  const subjectId = queryValue(c, 'subjectId', ID)
  return {
    ...(workflowId ? { workflowId } : {}),
    ...(status ? { status } : {}),
    ...(origin ? { origin } : {}),
    ...(subjectId ? { subjectId } : {}),
  }
}

function outboxFilter(c: Context<Env>): OutboxFilter {
  const status = queryValue(c, 'status', OUTBOX_STATUSES)
  const kind = queryValue(c, 'kind', OUTBOX_KINDS)
  const runId = queryValue(c, 'runId', ID)
  return {
    ...(status ? { status } : {}),
    ...(kind ? { kind } : {}),
    ...(runId ? { runId } : {}),
  }
}

function httpFrom(error: AutomationError) {
  return new HttpError(
    error.status,
    error.message,
    `errors.automation.${error.message}`,
    error.fields,
  )
}

export function registerAutomationRoutes(app: Hono<Env>, deps: AutomationRouteDeps) {
  const now = deps.now ?? (() => new Date())
  const publicLimiter = new RateLimiter(now, 30, 60_000)
  app.use(
    '/public/forms/*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['content-type', 'idempotency-key'],
      maxAge: 86_400,
    }),
  )

  const access = async (c: Context<Env>, permission: WorkspacePermission) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!membership || !workspaceId || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (deps.isFrozen && (await deps.isFrozen(workspaceId)) && c.req.method !== 'GET')
      throw new HttpError(403, 'PRODUCT_ACCESS_READ_ONLY', 'errors.productAccessReadOnly')
    return { workspaceId, actorId: userId, repo }
  }

  const finish = async (
    workspaceId: string,
    actorId: string,
    result: { status: number; body: unknown; audits: AutomationAudit[] },
  ) => {
    await writeAutomationAudits(
      deps.store,
      workspaceId,
      actorId,
      result.audits,
      now().toISOString(),
    )
    return result
  }

  const presentForm = (origin: string, body: unknown): unknown => {
    if (!body || typeof body !== 'object') return body
    const value = body as { items?: unknown; publicId?: unknown }
    if (Array.isArray(value.items))
      return { ...value, items: value.items.map((item) => presentForm(origin, item)) }
    if (typeof value.publicId !== 'string') return body
    const install = formInstall(origin, value.publicId)
    return install ? { ...value, ...install } : body
  }

  const run = async (
    c: Context<Env>,
    permission: WorkspacePermission,
    fn: (
      actorId: string,
    ) => Promise<{ status: number; body: unknown; audits: AutomationAudit[]; workspaceId: string }>,
    present?: (body: unknown) => unknown,
  ) => {
    const gate = await access(c, permission)
    try {
      const result = await fn(gate.actorId)
      const saved = await finish(result.workspaceId, gate.actorId, result)
      return c.json(present ? present(saved.body) : saved.body, saved.status as 200 | 201 | 409)
    } catch (error) {
      if (error instanceof AutomationError) {
        if (error.workspaceId && error.audits.length > 0)
          await writeAutomationAudits(
            deps.store,
            error.workspaceId,
            gate.actorId,
            error.audits,
            now().toISOString(),
          )
        throw httpFrom(error)
      }
      throw error
    }
  }

  app.get('/workspaces/:workspaceId/automation/settings', (c) =>
    run(c, 'workspace.read', () => deps.service.getSettings(c.req.param('workspaceId'))),
  )
  app.put('/workspaces/:workspaceId/automation/settings', (c) =>
    run(c, 'workspace.update', async () => {
      const body = await jsonObject(c)
      if (typeof body['automationEnabled'] !== 'boolean')
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
          automationEnabled: 'INVALID',
        })
      return deps.service.setSettings(c.req.param('workspaceId'), body['automationEnabled'])
    }),
  )

  const list = (c: Context<Env>) => {
    const limit = Number(c.req.query('limit'))
    const offset = Number(c.req.query('offset'))
    const direction = c.req.query('direction')
    return pageQuery({
      ...(Number.isInteger(limit) ? { limit } : {}),
      ...(Number.isInteger(offset) ? { offset } : {}),
      ...(direction === 'asc' || direction === 'desc' ? { direction } : {}),
    })
  }

  app.get('/workspaces/:workspaceId/automation/action-schema', async (c) => {
    await access(c, 'workspace.read')
    return c.json(deps.service.actionSchema())
  })
  app.get('/workspaces/:workspaceId/automation/workflows', (c) =>
    run(c, 'workspace.read', () => {
      const sort = c.req.query('sort') === 'name' ? 'name' : 'createdAt'
      return deps.service.listWorkflows(c.req.param('workspaceId'), { ...list(c), sort })
    }),
  )
  app.post('/workspaces/:workspaceId/automation/workflows', (c) =>
    run(c, 'workspace.update', async () => {
      const body = await jsonObject(c)
      const name = typeof body['name'] === 'string' ? body['name'] : ''
      const enabled = body['enabled'] === true
      return deps.service.saveWorkflow(
        c.req.param('workspaceId'),
        { name, enabled, definition: body['definition'] },
        idempotency(c, body),
      )
    }),
  )
  app.put('/workspaces/:workspaceId/automation/workflows/:workflowId', (c) =>
    run(c, 'workspace.update', async () => {
      const body = await jsonObject(c)
      const name = typeof body['name'] === 'string' ? body['name'] : ''
      const enabled = body['enabled'] === true
      return deps.service.saveWorkflow(
        c.req.param('workspaceId'),
        { id: c.req.param('workflowId'), name, enabled, definition: body['definition'] },
        idempotency(c, body),
      )
    }),
  )
  app.post('/workspaces/:workspaceId/automation/workflows/:workflowId/enable', (c) =>
    run(c, 'workspace.update', () =>
      deps.service.setWorkflowEnabled(c.req.param('workspaceId'), c.req.param('workflowId'), true),
    ),
  )
  app.post('/workspaces/:workspaceId/automation/workflows/:workflowId/disable', (c) =>
    run(c, 'workspace.update', () =>
      deps.service.setWorkflowEnabled(c.req.param('workspaceId'), c.req.param('workflowId'), false),
    ),
  )
  app.post('/workspaces/:workspaceId/automation/workflows/:workflowId/preview', (c) =>
    run(c, 'workspace.read', async () => {
      const body = await jsonObject(c)
      const subject = body['subject']
      if (!subject || typeof subject !== 'object' || Array.isArray(subject))
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { subject: 'INVALID' })
      const before = await deps.service.listRuns(
        c.req.param('workspaceId'),
        { workflowId: c.req.param('workflowId') },
        {
          limit: 1,
          offset: 0,
          direction: 'desc',
        },
      )
      const result = await deps.service.preview(
        c.req.param('workspaceId'),
        c.req.param('workflowId'),
        subject as Record<string, string | number | boolean | null | string[]>,
        body['confirm'] === true,
      )
      const after = await deps.service.listRuns(
        c.req.param('workspaceId'),
        { workflowId: c.req.param('workflowId') },
        {
          limit: 1,
          offset: 0,
          direction: 'desc',
        },
      )
      if (before.body.total !== after.body.total)
        throw new HttpError(500, 'PREVIEW_WROTE', 'errors.automation.PREVIEW_WROTE')
      return result
    }),
  )
  app.post('/workspaces/:workspaceId/automation/workflows/:workflowId/enroll', (c) =>
    run(c, 'workspace.update', async () => {
      const gate = await access(c, 'workspace.update')
      const body = await jsonObject(c)
      const origin = body['origin']
      if (
        origin !== 'user' &&
        origin !== 'workflow' &&
        origin !== 'integration' &&
        origin !== 'system' &&
        origin !== 'ai'
      )
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { origin: 'INVALID' })
      if (typeof body['subjectId'] !== 'string')
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
          subjectId: 'REQUIRED',
        })
      return deps.service.enroll(
        gate.workspaceId,
        {
          workflowId: c.req.param('workflowId'),
          subjectType: 'lead',
          subjectId: body['subjectId'],
          origin,
          confirm: body['confirm'] === true,
          actorId: gate.actorId,
          ...(typeof body['correlationId'] === 'string'
            ? { correlationId: body['correlationId'] }
            : {}),
        },
        idempotency(c, body),
      )
    }),
  )
  app.get('/workspaces/:workspaceId/automation/enrollments', (c) =>
    run(c, 'workspace.read', () =>
      deps.service.listEnrollments(
        c.req.param('workspaceId'),
        c.req.query('workflowId') ?? null,
        list(c),
      ),
    ),
  )
  app.post('/workspaces/:workspaceId/automation/enrollments/:enrollmentId/unenroll', (c) =>
    run(c, 'workspace.update', async () => {
      const gate = await access(c, 'workspace.update')
      const body = await jsonObject(c)
      const reason =
        typeof body['reason'] === 'string' && body['reason'].trim()
          ? body['reason'].trim().slice(0, 200)
          : 'owner'
      return deps.service.unenroll(
        gate.workspaceId,
        c.req.param('enrollmentId'),
        gate.actorId,
        reason,
      )
    }),
  )
  app.get('/workspaces/:workspaceId/automation/runs', (c) =>
    run(c, 'workspace.read', () =>
      deps.service.listRuns(c.req.param('workspaceId'), runFilter(c), list(c)),
    ),
  )
  app.get('/workspaces/:workspaceId/automation/runs/:runId', (c) =>
    run(c, 'workspace.read', () =>
      deps.service.getRun(c.req.param('workspaceId'), c.req.param('runId')),
    ),
  )
  app.post('/workspaces/:workspaceId/automation/runs/:runId/retry', (c) =>
    run(c, 'workspace.update', async () => {
      const body = await jsonObject(c)
      return deps.service.retryRun(
        c.req.param('workspaceId'),
        c.req.param('runId'),
        body['confirm'] === true,
      )
    }),
  )
  app.post('/workspaces/:workspaceId/automation/resume', (c) =>
    run(c, 'workspace.update', () => deps.service.resumeDue(c.req.param('workspaceId'))),
  )

  app.get('/workspaces/:workspaceId/automation/routing-rules', (c) =>
    run(c, 'workspace.read', () => deps.service.listRules(c.req.param('workspaceId'))),
  )
  app.post('/workspaces/:workspaceId/automation/routing-rules', (c) =>
    run(c, 'workspace.update', async () => {
      const body = await jsonObject(c)
      return deps.service.saveRule(c.req.param('workspaceId'), ruleInput(body))
    }),
  )
  app.put('/workspaces/:workspaceId/automation/routing-rules/:ruleId', (c) =>
    run(c, 'workspace.update', async () => {
      const body = await jsonObject(c)
      return deps.service.saveRule(c.req.param('workspaceId'), {
        ...ruleInput(body),
        id: c.req.param('ruleId'),
      })
    }),
  )

  app.get('/workspaces/:workspaceId/automation/leads/counts', (c) =>
    run(c, 'workspace.read', () => deps.service.countLeads(c.req.param('workspaceId'))),
  )
  app.get('/workspaces/:workspaceId/automation/leads', (c) =>
    run(c, 'workspace.read', () => {
      const sort = c.req.query('sort') === 'status' ? 'status' : 'createdAt'
      const status = c.req.query('status')
      const sourceType = c.req.query('sourceType')
      return deps.service.listLeads(c.req.param('workspaceId'), {
        ...list(c),
        sort,
        ...(status ? { status } : {}),
        ...(sourceType ? { sourceType } : {}),
      })
    }),
  )
  app.post('/workspaces/:workspaceId/automation/leads', (c) =>
    run(c, 'workspace.update', async () => {
      const gate = await access(c, 'workspace.update')
      const body = await jsonObject(c)
      return deps.service.createLead(
        gate.workspaceId,
        {
          sourceType: typeof body['sourceType'] === 'string' ? body['sourceType'] : '',
          sourceName: typeof body['sourceName'] === 'string' ? body['sourceName'] : '',
          ...(typeof body['email'] === 'string' ? { email: body['email'] } : {}),
          ...(typeof body['phone'] === 'string' ? { phone: body['phone'] } : {}),
          ...(typeof body['name'] === 'string' ? { name: body['name'] } : {}),
          attribution: body['attribution'],
          ...(typeof body['dedupKey'] === 'string' ? { dedupKey: body['dedupKey'] } : {}),
          ...(body['fields'] && typeof body['fields'] === 'object' && !Array.isArray(body['fields'])
            ? { fields: stringMap(body['fields']) }
            : {}),
        },
        idempotency(c, body),
        gate.actorId,
      )
    }),
  )
  app.post('/workspaces/:workspaceId/automation/leads/:leadId/accept', (c) =>
    run(c, 'workspace.update', () =>
      deps.service.decideLead(c.req.param('workspaceId'), c.req.param('leadId'), 'accept', null),
    ),
  )
  app.post('/workspaces/:workspaceId/automation/leads/:leadId/reject', (c) =>
    run(c, 'workspace.update', () =>
      deps.service.decideLead(c.req.param('workspaceId'), c.req.param('leadId'), 'reject', null),
    ),
  )
  app.post('/workspaces/:workspaceId/automation/leads/:leadId/assign', (c) =>
    run(c, 'workspace.update', async () => {
      const body = await jsonObject(c)
      const assigneeId = typeof body['assigneeId'] === 'string' ? body['assigneeId'] : null
      return deps.service.decideLead(
        c.req.param('workspaceId'),
        c.req.param('leadId'),
        'assign',
        assigneeId,
      )
    }),
  )

  app.get('/workspaces/:workspaceId/automation/forms', (c) =>
    run(
      c,
      'workspace.read',
      () => {
        const sort = c.req.query('sort') === 'name' ? 'name' : 'createdAt'
        return deps.service.listForms(c.req.param('workspaceId'), { ...list(c), sort })
      },
      (body) => presentForm(new URL(c.req.url).origin, body),
    ),
  )
  app.post('/workspaces/:workspaceId/automation/forms', (c) =>
    run(
      c,
      'workspace.update',
      async () => {
        const body = await jsonObject(c)
        return deps.service.saveForm(
          c.req.param('workspaceId'),
          { enabled: body['enabled'] !== false, definition: body['definition'] ?? body },
          idempotency(c, body),
        )
      },
      (body) => presentForm(new URL(c.req.url).origin, body),
    ),
  )
  app.put('/workspaces/:workspaceId/automation/forms/:formId', (c) =>
    run(
      c,
      'workspace.update',
      async () => {
        const body = await jsonObject(c)
        return deps.service.saveForm(
          c.req.param('workspaceId'),
          {
            id: c.req.param('formId'),
            enabled: body['enabled'] !== false,
            definition: body['definition'] ?? body,
          },
          idempotency(c, body),
        )
      },
      (body) => presentForm(new URL(c.req.url).origin, body),
    ),
  )
  app.get('/workspaces/:workspaceId/automation/forms/:formId/submissions', (c) =>
    run(c, 'workspace.read', () =>
      deps.service.listSubmissions(c.req.param('workspaceId'), c.req.param('formId'), list(c)),
    ),
  )

  app.get('/workspaces/:workspaceId/automation/tasks', (c) =>
    run(c, 'workspace.read', () => deps.service.listTasks(c.req.param('workspaceId'), list(c))),
  )
  app.get('/workspaces/:workspaceId/automation/outbox', (c) =>
    run(c, 'workspace.read', () =>
      deps.service.listOutbox(c.req.param('workspaceId'), list(c), outboxFilter(c)),
    ),
  )
  app.post('/workspaces/:workspaceId/automation/outbox/:outboxId/retry', (c) =>
    run(c, 'workspace.update', () =>
      deps.service.retryOutbox(c.req.param('workspaceId'), c.req.param('outboxId')),
    ),
  )

  app.get('/public/forms/:publicId', async (c) => {
    try {
      const result = await deps.service.publicForm(c.req.param('publicId'))
      return c.json(result.body)
    } catch (error) {
      if (error instanceof AutomationError) throw httpFrom(error)
      throw error
    }
  })
  app.post('/public/forms/:publicId/submissions', async (c) => {
    const publicId = c.req.param('publicId')
    if (!publicLimiter.allow(publicId))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    try {
      const result = await deps.service.submitPublic(publicId, body, idempotency(c, body))
      await writeAutomationAudits(
        deps.store,
        result.workspaceId,
        'system:public-form',
        result.audits,
        now().toISOString(),
      )
      return c.json(result.body, result.status as 201)
    } catch (error) {
      if (error instanceof AutomationError) {
        if (error.workspaceId)
          await writeAutomationAudits(
            deps.store,
            error.workspaceId,
            'system:public-form',
            error.audits,
            now().toISOString(),
          )
        throw httpFrom(error)
      }
      throw error
    }
  })
}

function stringMap(value: object): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') fields[key] = item
  }
  return fields
}

function ruleInput(body: Record<string, unknown>) {
  const name = typeof body['name'] === 'string' ? body['name'] : ''
  const priority = typeof body['priority'] === 'number' ? body['priority'] : 0
  const sourceType = typeof body['sourceType'] === 'string' ? body['sourceType'] : null
  const assigneeId = typeof body['assigneeId'] === 'string' ? body['assigneeId'] : null
  const workflowId = typeof body['workflowId'] === 'string' ? body['workflowId'] : null
  return { name, enabled: body['enabled'] !== false, priority, sourceType, assigneeId, workflowId }
}
