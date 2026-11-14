import { randomUUID } from 'node:crypto'
import {
  crmDisplayName,
  workspaceRoleHasPermission,
  type CrmActor,
  type CrmDeal,
  type CrmRecord,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import type { CrmService } from './crm-service'
import { bearer, HttpError, jsonObject, type Env } from './http'
import type { AuthService } from '@aera/auth'

/**
 * Повторные продажи (amoCRM «Покупатели»): when a deal is won, AERA puts the same client into the
 * «Покупатели» pipeline with the next purchase expected in N days, at the same amount, with the
 * same contact/company and owner, plus a call task on that day. A won repeat purchase starts the
 * next cycle, so regular clients stay on the board with their next date.
 *
 * A sweep reads deals that changed since the last run (no write hooks), keeps the cursor and the
 * settings in `workspace_documents`, and creates every repeat deal with a CRM idempotency key, so
 * a retried or overlapping sweep never doubles a client.
 */

export const REPEAT_SALES_COLLECTION = 'repeat_sales'
const SETTINGS_ID = 'settings'
const DAY_MS = 86_400_000

export type RepeatSalesSettings = {
  enabled: boolean
  /** Days from the won date to the expected next purchase. */
  intervalDays: number
  /** Create an AERA call task for the owner on the expected date. */
  createTask: boolean
  /** The «Покупатели» pipeline AERA created; null until first enabled. */
  pipelineId: string | null
  /** Won deals are taken from this moment on; earlier wins are not back-filled. */
  enabledAt: string | null
  /** Sweep cursor: deals updated at or after this were not read yet. */
  cursor: string | null
}

export const DEFAULT_REPEAT_SALES: RepeatSalesSettings = {
  enabled: false,
  intervalDays: 30,
  createTask: true,
  pipelineId: null,
  enabledAt: null,
  cursor: null,
}

const BUYER_STAGES = [
  { ru: 'Ожидается покупка', en: 'Purchase expected', kind: 'open', probability: 40 },
  { ru: 'Связались', en: 'Contacted', kind: 'open', probability: 60 },
  { ru: 'Счёт выставлен', en: 'Invoiced', kind: 'open', probability: 80 },
  { ru: 'Купил повторно', en: 'Bought again', kind: 'won', probability: 100 },
  { ru: 'Не купил', en: 'Did not buy', kind: 'lost', probability: 0 },
] as const

const system: CrmActor = { userId: null, origin: 'integration' }

export async function readRepeatSales(repo: WorkspaceRepository): Promise<RepeatSalesSettings> {
  const doc = await repo.getWorkspaceDocument(REPEAT_SALES_COLLECTION, SETTINGS_ID)
  return { ...DEFAULT_REPEAT_SALES, ...((doc?.doc ?? {}) as Partial<RepeatSalesSettings>) }
}

async function writeRepeatSales(
  repo: WorkspaceRepository,
  settings: RepeatSalesSettings,
  at: string,
) {
  await repo.putWorkspaceDocument({
    workspaceId: repo.workspaceId,
    collection: REPEAT_SALES_COLLECTION,
    id: SETTINGS_ID,
    doc: settings as unknown as Record<string, unknown>,
    createdAt: at,
    updatedAt: at,
  })
}

/** The «Покупатели» pipeline: the stored one if it still exists, else a fresh one. */
async function ensurePipeline(
  crm: CrmService,
  workspaceId: string,
  stored: string | null,
  locale: string,
): Promise<string> {
  const pipelines = await crm.listPipelines(workspaceId)
  const found = pipelines.find((item) => item.id === stored && !item.archivedAt)
  if (found) return found.id
  const ru = !locale.startsWith('en')
  const created = await crm.createPipeline(
    workspaceId,
    {
      name: ru ? 'Покупатели' : 'Repeat buyers',
      stages: BUYER_STAGES.map((stage) => ({
        name: ru ? stage.ru : stage.en,
        kind: stage.kind,
        probability: stage.probability,
      })),
    },
    system,
  )
  return created.id
}

const addDays = (iso: string, days: number) =>
  new Date(Date.parse(iso) + days * DAY_MS).toISOString().slice(0, 10)

async function createCallTask(
  repo: WorkspaceRepository,
  input: {
    key: string
    title: string
    body: string
    ownerId: string
    dueAt: string
    dealId: string
  },
) {
  try {
    await repo.work().commit({ key: input.key, hash: input.key }, (engine) => ({
      status: 201,
      body: engine.createTask(
        {
          title: input.title,
          body: input.body,
          type: 'call',
          ownerId: input.ownerId,
          origin: 'system',
          dueAt: input.dueAt,
          associations: [{ entityType: 'deal', entityId: input.dealId }],
        },
        'system',
      ),
    }))
  } catch {
    // The repeat deal itself carries the date; a task failure must not stop the sweep.
  }
}

/** Creates the repeat deals for one workspace; returns how many were created. */
export async function sweepRepeatSales(input: {
  repo: WorkspaceRepository
  crm: CrmService
  now: Date
}): Promise<number> {
  const { repo, crm } = input
  const workspaceId = repo.workspaceId
  const settings = await readRepeatSales(repo)
  if (!settings.enabled || !settings.pipelineId || !settings.enabledAt) return 0
  const startedAt = input.now.toISOString()
  const since = settings.cursor ?? settings.enabledAt
  const pipelines = await crm.listPipelines(workspaceId)
  const buyers = pipelines.find((item) => item.id === settings.pipelineId)
  const firstBuyerStage = buyers?.stages.find((stage) => stage.kind === 'open')
  if (!buyers || !firstBuyerStage) return 0
  const wonStages = pipelines.flatMap((pipeline) =>
    pipeline.stages.filter((stage) => stage.kind === 'won').map((stage) => stage.id),
  )
  let created = 0
  for (const stageId of wonStages) {
    let cursor: string | undefined
    for (let page = 0; page < 20; page += 1) {
      const result = await crm.store.listRecords(workspaceId, 'deal', {
        stageId,
        updatedSince: since,
        sort: 'updatedAt',
        direction: 'asc',
        limit: 100,
        ...(cursor ? { cursor } : {}),
      })
      for (const record of result.items as CrmRecord[]) {
        if (record.objectType !== 'deal' || record.deletedAt) continue
        const deal = record as CrmDeal
        const wonAt = deal.closedAt ?? deal.stageChangedAt
        // Only wins after the switch was turned on; old history is not back-filled.
        if (!wonAt || wonAt < settings.enabledAt) continue
        if (await createRepeat({ repo, crm, deal, wonAt, settings, stageId: firstBuyerStage.id }))
          created += 1
      }
      if (!result.nextCursor) break
      cursor = result.nextCursor
    }
  }
  await writeRepeatSales(repo, { ...(await readRepeatSales(repo)), cursor: startedAt }, startedAt)
  return created
}

async function createRepeat(input: {
  repo: WorkspaceRepository
  crm: CrmService
  deal: CrmDeal
  wonAt: string
  settings: RepeatSalesSettings
  stageId: string
}): Promise<boolean> {
  const { repo, crm, deal, settings } = input
  const workspaceId = repo.workspaceId
  const detail = await crm.get(workspaceId, 'deal', deal.id)
  const links = detail.associations
    .map((link) => ({
      deletedAt: link.deletedAt,
      ...(link.fromType === 'deal' && link.fromId === deal.id
        ? { type: link.toType, id: link.toId }
        : { type: link.fromType, id: link.fromId }),
    }))
    .filter((link) => !link.deletedAt && (link.type === 'contact' || link.type === 'company'))
  let client = ''
  for (const link of links) {
    const record = await crm.store.getRecord(
      workspaceId,
      link.type as 'contact' | 'company',
      link.id,
    )
    if (record && !record.deletedAt) {
      client = crmDisplayName(record)
      break
    }
  }
  const label = client || deal.name
  const due = addDays(input.wonAt, settings.intervalDays)
  const result = await crm.create(
    workspaceId,
    'deal',
    {
      name: `Повторная покупка: ${label}`.slice(0, 200),
      pipelineId: settings.pipelineId,
      stageId: input.stageId,
      expectedCloseDate: due,
      ...(deal.amountMinor !== null
        ? { amountMinor: deal.amountMinor, currency: deal.currency }
        : {}),
      ...(deal.ownerUserId ? { ownerUserId: deal.ownerUserId } : {}),
    },
    system,
    { scope: 'repeat_sales', key: `${deal.id}:${input.wonAt}` },
  )
  if (!result.created) return false
  for (const link of links)
    try {
      await crm.associate(
        workspaceId,
        { type: 'deal', id: result.record.id },
        { type: link.type as 'contact' | 'company', id: link.id },
        null,
        system,
      )
    } catch {
      // A removed contact must not block the repeat deal.
    }
  if (settings.createTask && deal.ownerUserId)
    await createCallTask(repo, {
      key: `repeat_sales:${result.record.id}`,
      title: `Предложить повторную покупку: ${label}`.slice(0, 200),
      body: `Клиент купил ${input.wonAt.slice(0, 10)}. Пора напомнить о себе и предложить повторную покупку.`,
      ownerId: deal.ownerUserId,
      dueAt: `${due}T07:00:00.000Z`,
      dealId: result.record.id,
    })
  return true
}

export function startRepeatSalesScheduler(deps: {
  tenants: TenantStore
  crm: CrmService
  now?: () => Date
  intervalMs?: number
  log?: (message: string, fields: Record<string, unknown>) => void
}) {
  const now = deps.now ?? (() => new Date())
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      for (const workspaceId of await deps.tenants.listWorkspaceIds()) {
        try {
          const repo = await deps.tenants.forWorkspace(workspaceId)
          await sweepRepeatSales({ repo, crm: deps.crm, now: now() })
        } catch (error) {
          deps.log?.('repeat_sales.sweep_failed', {
            workspaceId,
            error: error instanceof Error ? error.message.slice(0, 200) : 'unknown',
          })
        }
      }
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void tick(), deps.intervalMs ?? 10 * 60_000)
  timer.unref?.()
  return () => clearInterval(timer)
}

type Access = (
  c: Context<Env>,
  permission: WorkspacePermission,
) => Promise<{ repo: WorkspaceRepository; userId: string }>

export function registerRepeatSalesRoutes(
  app: Hono<Env>,
  deps: {
    auth: AuthService
    store: Pick<TenantStore, 'listMemberships' | 'forWorkspace'>
    crm: CrmService
    now?: () => Date
  },
) {
  const now = deps.now ?? (() => new Date())
  const access: Access = async (c, permission) => {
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
    return { repo: await deps.store.forWorkspace(workspaceId), userId }
  }

  const view = (settings: RepeatSalesSettings) => ({
    enabled: settings.enabled,
    intervalDays: settings.intervalDays,
    createTask: settings.createTask,
    pipelineId: settings.pipelineId,
    enabledAt: settings.enabledAt,
  })

  const path = '/workspaces/:workspaceId/repeat-sales'

  app.get(path, async (c) => {
    const { repo } = await access(c, 'crm.read')
    return c.json({ repeatSales: view(await readRepeatSales(repo)) })
  })

  app.put(path, async (c) => {
    const { repo, userId } = await access(c, 'crm.settings')
    const body = await jsonObject(c)
    const problems: Record<string, string> = {}
    if (typeof body['enabled'] !== 'boolean') problems['enabled'] = 'INVALID'
    const interval = body['intervalDays'] ?? DEFAULT_REPEAT_SALES.intervalDays
    if (
      typeof interval !== 'number' ||
      !Number.isInteger(interval) ||
      interval < 1 ||
      interval > 730
    )
      problems['intervalDays'] = 'INVALID'
    if ('createTask' in body && typeof body['createTask'] !== 'boolean')
      problems['createTask'] = 'INVALID'
    if (Object.keys(problems).length)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', problems)
    const current = await readRepeatSales(repo)
    const at = now().toISOString()
    const workspace = await repo.getWorkspace()
    const enabled = body['enabled'] === true
    const next: RepeatSalesSettings = {
      ...current,
      enabled,
      intervalDays: interval as number,
      createTask:
        body['createTask'] === undefined ? current.createTask : body['createTask'] === true,
      pipelineId: enabled
        ? await ensurePipeline(deps.crm, repo.workspaceId, current.pipelineId, workspace.locale)
        : current.pipelineId,
      // Turning it on again starts from now: wins while it was off are not back-filled.
      enabledAt: enabled ? (current.enabled ? current.enabledAt : at) : current.enabledAt,
      cursor: enabled && !current.enabled ? at : current.cursor,
    }
    await writeRepeatSales(repo, next, at)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: userId,
      action: 'lifecycle_changed',
      targetType: 'repeat_sales',
      targetId: repo.workspaceId,
      at,
      details: { enabled, intervalDays: next.intervalDays },
    })
    return c.json({ repeatSales: view(next) })
  })
}
