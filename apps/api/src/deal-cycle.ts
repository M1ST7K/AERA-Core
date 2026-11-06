import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import {
  DEFAULT_DEAL_CYCLE_POLICY,
  parseDealCyclePolicy,
  workspaceRoleHasPermission,
  type DealCycleReport,
  type DealCycleRow,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import { dealCycleWorkspace } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { escapeHtml, type Lang } from './telegram-text'

export const DEAL_CYCLE_DAYS = { min: 7, max: 365, default: 30 } as const
/** The digest looks at 30 days: a week holds too few closed deals for a stable cycle. */
export const DIGEST_CYCLE_DAYS = 30

/** The digest line for a workspace, or null without data or on any failure (never blocks the digest). */
export async function dealCycleDigest(
  repo: WorkspaceRepository,
  at: Date,
  lang: Lang,
): Promise<string | null> {
  try {
    return dealCycleDigestLine(
      await dealCycleWorkspace(repo, { now: at, days: DIGEST_CYCLE_DAYS }),
      lang,
    )
  } catch {
    return null
  }
}

export type DealCycleDto = Omit<DealCycleReport, 'byOwner'> & {
  days: number
  computedAt: string
  isDefaultPolicy: boolean
  canManagePolicy: boolean
  policy: unknown
  byOwner: Array<DealCycleRow & { label: string | null }>
}

const days = (value: string | undefined) => {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= DEAL_CYCLE_DAYS.min && parsed <= DEAL_CYCLE_DAYS.max
    ? parsed
    : DEAL_CYCLE_DAYS.default
}

/** Staff names the sources reported, by provider id (the deal's `relations.staff`). */
async function staffLabels(repo: WorkspaceRepository): Promise<Map<string, string>> {
  const labels = new Map<string, string>()
  for (const record of await repo.listRecords())
    if (
      !record.deleted &&
      record.canonicalType === 'staff_member' &&
      record.attributes.displayLabel
    )
      labels.set(record.source.providerEntityId, record.attributes.displayLabel)
  return labels
}

/**
 * The digest line: «Цикл сделки: 12 дн. (было 15) · 8 сделок». None without deals in the period,
 * so the summary never shows a cycle of 0.
 */
export function dealCycleDigestLine(
  report: Pick<DealCycleReport, 'current' | 'previous'>,
  lang: Lang,
): string | null {
  const { current, previous } = report
  if (current.medianDays === null) return null
  const ru = lang === 'ru'
  const fmt = (value: number) =>
    new Intl.NumberFormat(ru ? 'ru-RU' : 'en-US', { maximumFractionDigits: 1 }).format(value)
  const was =
    previous.medianDays !== null
      ? ru
        ? ` (было ${fmt(previous.medianDays)})`
        : ` (was ${fmt(previous.medianDays)})`
      : ''
  const approx = current.approximate ? ' ≈' : ''
  const label = ru
    ? `Цикл сделки (${DIGEST_CYCLE_DAYS} дн.)`
    : `Deal cycle (${DIGEST_CYCLE_DAYS} d)`
  const unit = ru ? 'дн.' : 'd'
  const deals = ru ? `${current.deals} сд.` : `${current.deals} deals`
  return `${label}:${approx} <b>${escapeHtml(fmt(current.medianDays))} ${unit}</b>${escapeHtml(was)} · ${escapeHtml(deals)}`
}

export function registerDealCycleRoutes(
  app: Hono<Env>,
  deps: { auth: AuthService; store: TenantStore; now?: () => Date },
): void {
  const now = deps.now ?? (() => new Date())

  const member = async (c: Context<Env>, permission: WorkspacePermission) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId') ?? ''
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId && item.status === 'active',
    )
    if (!membership) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: permission })
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { userId, role: membership.role, repo }
  }

  app.get('/workspaces/:workspaceId/deal-cycle', async (c) => {
    const { role, repo } = await member(c, 'sales.read')
    const at = now()
    const span = days(c.req.query('days'))
    const [report, labels] = await Promise.all([
      dealCycleWorkspace(repo, { now: at, days: span }),
      staffLabels(repo),
    ])
    c.header('Cache-Control', 'no-store')
    return c.json<DealCycleDto>({
      ...report,
      days: span,
      computedAt: at.toISOString(),
      canManagePolicy: workspaceRoleHasPermission(role, 'sales.manage'),
      byOwner: report.byOwner.map((row) => ({
        ...row,
        label: row.key ? (labels.get(row.key) ?? null) : null,
      })),
    })
  })

  app.get('/workspaces/:workspaceId/deal-cycle/policy', async (c) => {
    const { repo } = await member(c, 'sales.read')
    const stored = await repo.getDealCyclePolicy()
    return c.json({
      policy: stored?.policy ?? DEFAULT_DEAL_CYCLE_POLICY,
      isDefaultPolicy: !stored,
      updatedAt: stored?.updatedAt ?? null,
    })
  })

  app.put('/workspaces/:workspaceId/deal-cycle/policy', async (c) => {
    const { userId, repo } = await member(c, 'sales.manage')
    const policy = parseDealCyclePolicy(await jsonObject(c))
    if (!policy)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { rules: 'INVALID' })
    const at = now().toISOString()
    await repo.setDealCyclePolicy({ policy, updatedBy: userId, updatedAt: at })
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId: userId,
      action: 'deal_cycle_policy_changed',
      targetType: 'deal_cycle_policy',
      targetId: repo.workspaceId,
      at,
      details: { rules: String(policy.rules.length) },
    })
    return c.json({ policy, isDefaultPolicy: false, updatedAt: at })
  })
}
