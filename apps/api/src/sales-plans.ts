import type { AuthService } from '@aera/auth'
import {
  SALES_PLAN_METRICS,
  TEAM_PLAN_OWNER,
  type CrmDealPeriodTotal,
  type CrmDealTotal,
  type SalesPlan,
  type SalesPlanMetric,
  type SalesPlanStore,
} from '@aera/db'
import { workspaceRoleHasPermission, type CrmDeal, type CrmStage } from '@aera/domain'
import type { Context, Hono } from 'hono'
import { zonedTime } from './calendar'
import type { CrmService } from './crm-service'
import { bearer, HttpError, jsonObject, type Env } from './http'
import type { TeamTenantStore } from './team'

/**
 * Sales plans and per-manager results (Pipedrive «Goals» / HubSpot «Forecast» style).
 * Results are computed from native CRM deals and tasks for one calendar month in the
 * workspace time zone. Amounts count only the base currency; a won deal without an amount
 * or in another currency is reported as unknown and never counted as zero.
 */

export type SalesPlanDeps = {
  auth: AuthService
  store: TeamTenantStore
  plans: SalesPlanStore
  crm: CrmService
  now?: () => Date
}

const PERIOD = /^(\d{4})-(0[1-9]|1[0-2])$/
const OWNER_KEY = /^[A-Za-z0-9_-]{1,80}$/
const MAX_TARGET = 1_000_000_000_000_000
export const UNASSIGNED_OWNER = 'unassigned'

type Row = {
  ownerKey: string
  wonAmountMinor: number
  wonAmountUnknown: number
  wonCount: number
  lostCount: number
  winRate: number | null
  newDeals: number
  avgCycleDays: number | null
  openCount: number
  pipelineMinor: number
  weightedMinor: number
  tasksDone: number
}

const emptyRow = (ownerKey: string): Row => ({
  ownerKey,
  wonAmountMinor: 0,
  wonAmountUnknown: 0,
  wonCount: 0,
  lostCount: 0,
  winRate: null,
  newDeals: 0,
  avgCycleDays: null,
  openCount: 0,
  pipelineMinor: 0,
  weightedMinor: 0,
  tasksDone: 0,
})

const monthOf = (iso: string | null, timeZone: string): string | null => {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date)
  const year = parts.find((part) => part.type === 'year')?.value
  const month = parts.find((part) => part.type === 'month')?.value
  return year && month ? `${year}-${month}` : null
}

const safeZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return zone
  } catch {
    return 'UTC'
  }
}

const metricValue = (row: Row, metric: SalesPlanMetric): number | null => {
  switch (metric) {
    case 'won_amount':
      return row.wonAmountUnknown > 0 && row.wonAmountMinor === 0 ? null : row.wonAmountMinor
    case 'won_count':
      return row.wonCount
    case 'new_deals':
      return row.newDeals
    case 'tasks_done':
      return row.tasksDone
  }
}

export function computeSalesResults(input: {
  deals: readonly CrmDeal[]
  /** Open pipeline counted in the database; when given, open deals in `deals` are ignored. */
  openTotals?: readonly CrmDealTotal[]
  /** New, won and lost in the month, counted in the database. */
  periodTotals?: readonly CrmDealPeriodTotal[]
  stages: ReadonlyMap<string, CrmStage>
  tasks: ReadonlyArray<{ ownerId: string | null; status: string; updatedAt: string }>
  period: string
  timeZone: string
  currency: string
}) {
  const rows = new Map<string, Row & { cycleSum: number; cycleCount: number }>()
  const row = (owner: string | null) => {
    const key = owner ?? UNASSIGNED_OWNER
    let current = rows.get(key)
    if (!current) {
      current = { ...emptyRow(key), cycleSum: 0, cycleCount: 0 }
      rows.set(key, current)
    }
    return current
  }
  const inPeriod = (iso: string | null) => monthOf(iso, input.timeZone) === input.period
  for (const deal of input.deals) {
    if (deal.deletedAt) continue
    const stage = input.stages.get(deal.stageId)
    const kind = stage?.kind ?? 'open'
    const known = deal.amountMinor !== null && deal.currency === input.currency
    if (inPeriod(deal.createdAt)) row(deal.ownerUserId).newDeals += 1
    if (kind === 'won' && inPeriod(deal.closedAt)) {
      const target = row(deal.ownerUserId)
      target.wonCount += 1
      if (known) target.wonAmountMinor += deal.amountMinor!
      else target.wonAmountUnknown += 1
      const days = (Date.parse(deal.closedAt!) - Date.parse(deal.createdAt)) / 86_400_000
      if (Number.isFinite(days) && days >= 0) {
        target.cycleSum += days
        target.cycleCount += 1
      }
    } else if (kind === 'lost' && inPeriod(deal.closedAt)) {
      row(deal.ownerUserId).lostCount += 1
    } else if (kind === 'open' && !input.openTotals) {
      const target = row(deal.ownerUserId)
      target.openCount += 1
      if (known) {
        target.pipelineMinor += deal.amountMinor!
        if (stage?.probability !== null && stage?.probability !== undefined)
          target.weightedMinor += Math.round((deal.amountMinor! * stage.probability) / 100)
      }
    }
  }
  for (const total of input.periodTotals ?? []) {
    const kind = input.stages.get(total.stageId)?.kind ?? 'open'
    const target = row(total.ownerUserId)
    target.newDeals += total.created
    if (kind === 'won') {
      target.wonCount += total.closed
      target.wonAmountMinor += total.closedAmountMinor
      target.wonAmountUnknown += total.closedAmountUnknown
      target.cycleSum += total.cycleDaysSum
      target.cycleCount += total.cycleCount
    } else if (kind === 'lost') target.lostCount += total.closed
  }
  for (const total of input.openTotals ?? []) {
    const stage = input.stages.get(total.stageId)
    if ((stage?.kind ?? 'open') !== 'open') continue
    const target = row(total.ownerUserId)
    target.openCount += total.count
    target.pipelineMinor += total.amountMinor
    if (stage?.probability !== null && stage?.probability !== undefined)
      target.weightedMinor += Math.round((total.amountMinor * stage.probability) / 100)
  }
  for (const task of input.tasks)
    if (task.status === 'completed' && task.ownerId && inPeriod(task.updatedAt))
      row(task.ownerId).tasksDone += 1

  const finish = ({
    cycleSum,
    cycleCount,
    ...item
  }: Row & { cycleSum: number; cycleCount: number }): Row => ({
    ...item,
    winRate:
      item.wonCount + item.lostCount > 0
        ? Math.round((item.wonCount / (item.wonCount + item.lostCount)) * 1000) / 1000
        : null,
    avgCycleDays: cycleCount ? Math.round((cycleSum / cycleCount) * 10) / 10 : null,
  })
  const owners = [...rows.values()].map(finish)
  const team = owners.reduce<Row & { cycleSum: number; cycleCount: number }>(
    (sum, item) => {
      for (const field of [
        'wonAmountMinor',
        'wonAmountUnknown',
        'wonCount',
        'lostCount',
        'newDeals',
        'openCount',
        'pipelineMinor',
        'weightedMinor',
        'tasksDone',
      ] as const)
        sum[field] += item[field]
      return sum
    },
    { ...emptyRow(TEAM_PLAN_OWNER), cycleSum: 0, cycleCount: 0 },
  )
  for (const item of rows.values()) {
    team.cycleSum += item.cycleSum
    team.cycleCount += item.cycleCount
  }
  return { owners, team: finish(team) }
}

export function registerSalesPlanRoutes(app: Hono<Env>, deps: SalesPlanDeps) {
  const now = deps.now ?? (() => new Date())

  const access = async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId') ?? ''
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, 'sales.read'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: 'sales.read' })
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return {
      workspaceId,
      userId,
      repo,
      workspace,
      manager: workspaceRoleHasPermission(membership.role, 'sales.manage'),
    }
  }

  const currentPeriod = (timeZone: string) => monthOf(now().toISOString(), timeZone)!

  app.get('/workspaces/:workspaceId/sales-plans', async (c) => {
    const { workspaceId, userId, repo, workspace, manager } = await access(c)
    const timeZone = safeZone(workspace.timezone)
    const period = c.req.query('period') ?? currentPeriod(timeZone)
    if (!PERIOD.test(period))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { period: 'INVALID' })

    // Everything is counted in the database: the answer costs the same for 100 deals or 100 000.
    const [year, month] = period.split('-').map(Number) as [number, number]
    const next =
      month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`
    const scope = manager ? {} : { ownerUserIds: [userId] }
    const periodTotals = await deps.crm.store.dealPeriodTotals(workspaceId, {
      from: new Date(zonedTime(`${period}-01`, 0, timeZone)).toISOString(),
      to: new Date(zonedTime(next, 0, timeZone)).toISOString(),
      currency: workspace.baseCurrency,
      ...scope,
    })
    const stages = new Map<string, CrmStage>()
    for (const pipeline of await deps.crm.listPipelines(workspaceId))
      for (const stage of pipeline.stages) stages.set(stage.id, stage)
    const tasks = await repo.work().read((engine) =>
      engine
        .snapshot()
        .tasks.filter((task) => manager || task.ownerId === userId)
        .map((task) => ({ ownerId: task.ownerId, status: task.status, updatedAt: task.updatedAt })),
    )
    const openTotals = await deps.crm.store.dealTotals(workspaceId, {
      currency: workspace.baseCurrency,
      ...scope,
    })
    const results = computeSalesResults({
      deals: [],
      openTotals,
      periodTotals,
      stages,
      tasks,
      period,
      timeZone,
      currency: workspace.baseCurrency,
    })
    const plans = (await deps.plans.list(workspaceId, period)).filter(
      (plan) => manager || plan.ownerKey === userId || plan.ownerKey === TEAM_PLAN_OWNER,
    )
    const withPlans = (row: ReturnType<typeof computeSalesResults>['team']) => ({
      ...row,
      plans: Object.fromEntries(
        plans
          .filter((plan) => plan.ownerKey === row.ownerKey)
          .map((plan) => {
            const actual = metricValue(row, plan.metric)
            return [
              plan.metric,
              {
                target: plan.target,
                actual,
                progress:
                  actual === null || plan.target <= 0
                    ? null
                    : Math.round((actual / plan.target) * 1000) / 1000,
              },
            ]
          }),
      ),
    })
    // A planned manager with no deals yet still gets a row.
    const owners = new Map(results.owners.map((row) => [row.ownerKey, row]))
    for (const plan of plans)
      if (plan.ownerKey !== TEAM_PLAN_OWNER && !owners.has(plan.ownerKey))
        owners.set(plan.ownerKey, emptyRow(plan.ownerKey))
    if (!manager && !owners.has(userId)) owners.set(userId, emptyRow(userId))

    return c.json({
      period,
      timeZone,
      currency: workspace.baseCurrency,
      scope: manager ? 'team' : 'own',
      canEdit: manager,
      truncated: false,
      team: withPlans(results.team),
      owners: [...owners.values()]
        .filter((row) => manager || row.ownerKey === userId)
        .map(withPlans),
    })
  })

  app.put('/workspaces/:workspaceId/sales-plans', async (c) => {
    const { workspaceId, userId, manager } = await access(c)
    if (!manager)
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
        required: 'sales.manage',
      })
    const body = await jsonObject(c)
    const period = body['period']
    const ownerKey = body['ownerKey']
    const metric = body['metric']
    const target = body['target']
    const fields: Record<string, string> = {}
    if (typeof period !== 'string' || !PERIOD.test(period)) fields['period'] = 'INVALID'
    if (
      typeof ownerKey !== 'string' ||
      (ownerKey !== TEAM_PLAN_OWNER && (!OWNER_KEY.test(ownerKey) || ownerKey === UNASSIGNED_OWNER))
    )
      fields['ownerKey'] = 'INVALID'
    if (typeof metric !== 'string' || !(SALES_PLAN_METRICS as readonly string[]).includes(metric))
      fields['metric'] = 'INVALID'
    if (
      target !== null &&
      (typeof target !== 'number' ||
        !Number.isSafeInteger(target) ||
        target < 1 ||
        target > MAX_TARGET)
    )
      fields['target'] = 'INVALID'
    if (Object.keys(fields).length)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', fields)
    if (ownerKey !== TEAM_PLAN_OWNER) {
      const member = (await deps.store.listMemberships(ownerKey as string)).find(
        (item) => item.workspaceId === workspaceId && item.status === 'active',
      )
      if (!member)
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
          ownerKey: 'NOT_MEMBER',
        })
    }
    if (target === null) {
      await deps.plans.remove(
        workspaceId,
        period as string,
        ownerKey as string,
        metric as SalesPlanMetric,
      )
      return c.json({ ok: true, plan: null })
    }
    const plan: SalesPlan = {
      period: period as string,
      ownerKey: ownerKey as string,
      metric: metric as SalesPlanMetric,
      target: target as number,
      updatedAt: now().toISOString(),
      updatedBy: userId,
    }
    await deps.plans.put(workspaceId, plan)
    return c.json({ ok: true, plan })
  })
}
