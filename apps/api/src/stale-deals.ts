import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import {
  DEFAULT_STALE_DEAL_POLICY,
  findStaleDeals,
  parseStaleDealPolicy,
  workspaceRoleHasPermission,
  type RequiredFieldRule,
  type StaleDeal,
  type StaleDealPolicy,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'

/** At most this many deals per answer; `total` says how many there are. */
export const STALE_DEAL_PAGE = 100

export type StaleDealsDto = {
  computedAt: string
  policy: StaleDealPolicy
  /** True until the owner saves a policy: the default thresholds are in force. */
  isDefaultPolicy: boolean
  total: number
  deals: StaleDeal[]
  /** Open deals the source gives no current stage for: they cannot be checked. */
  withoutStage: number
  /** Open deals in stages the policy never flags. */
  exempt: number
  canManagePolicy: boolean
}

export async function loadStaleDeals(repo: WorkspaceRepository, at: Date) {
  const [records, connections, stored] = await Promise.all([
    repo.listRecords(),
    repo.listConnections(),
    repo.getStaleDealPolicy(),
  ])
  const required = new Map<string, readonly RequiredFieldRule[]>()
  await Promise.all(
    connections.map(async (connection) => {
      const mapping = await repo.getMapping(connection.id)
      required.set(connection.id, mapping?.requiredFields ?? [])
    }),
  )
  const live = new Set(
    connections
      .filter((connection) => connection.health.status !== 'disconnected')
      .map((connection) => connection.id),
  )
  const policy = stored?.policy ?? DEFAULT_STALE_DEAL_POLICY
  const scan = findStaleDeals({
    records: records.filter((record) => live.has(record.connectionId)),
    policy,
    requiredFields: (connectionId) => required.get(connectionId) ?? [],
    now: at,
  })
  return { ...scan, policy, isDefaultPolicy: !stored }
}

export function registerStaleDealRoutes(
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

  app.get('/workspaces/:workspaceId/stale-deals', async (c) => {
    const { role, repo } = await member(c, 'sales.read')
    const at = now()
    const result = await loadStaleDeals(repo, at)
    c.header('Cache-Control', 'no-store')
    return c.json<StaleDealsDto>({
      computedAt: at.toISOString(),
      policy: result.policy,
      isDefaultPolicy: result.isDefaultPolicy,
      total: result.deals.length,
      deals: result.deals.slice(0, STALE_DEAL_PAGE),
      withoutStage: result.withoutStage,
      exempt: result.exempt,
      canManagePolicy: workspaceRoleHasPermission(role, 'sales.manage'),
    })
  })

  app.get('/workspaces/:workspaceId/stale-deals/policy', async (c) => {
    const { repo } = await member(c, 'sales.read')
    const stored = await repo.getStaleDealPolicy()
    return c.json({
      policy: stored?.policy ?? DEFAULT_STALE_DEAL_POLICY,
      isDefaultPolicy: !stored,
      updatedAt: stored?.updatedAt ?? null,
    })
  })

  app.put('/workspaces/:workspaceId/stale-deals/policy', async (c) => {
    const { userId, repo } = await member(c, 'sales.manage')
    const parsed = parseStaleDealPolicy(await jsonObject(c))
    if ('error' in parsed)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        [parsed.error]: 'INVALID',
      })
    // Recipients must be active members who may see deals: the alert carries deal names.
    for (const recipient of parsed.policy.recipients) {
      const membership = (await deps.store.listMemberships(recipient)).find(
        (item) => item.workspaceId === repo.workspaceId && item.status === 'active',
      )
      if (!membership || !workspaceRoleHasPermission(membership.role, 'sales.read'))
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
          recipients: 'INVALID',
        })
    }
    const at = now().toISOString()
    await repo.setStaleDealPolicy({ policy: parsed.policy, updatedBy: userId, updatedAt: at })
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId: userId,
      action: 'stale_deal_policy_changed',
      targetType: 'stale_deal_policy',
      targetId: repo.workspaceId,
      at,
      details: {
        defaultDays: String(parsed.policy.defaultDays),
        rules: String(parsed.policy.rules.length),
        keyFields: String(parsed.policy.keyFields.length),
        recipients: String(parsed.policy.recipients.length),
        quietHours: parsed.policy.quietHours
          ? `${parsed.policy.quietHours.startHour}-${parsed.policy.quietHours.endHour}`
          : 'off',
      },
    })
    return c.json({ policy: parsed.policy, isDefaultPolicy: false, updatedAt: at })
  })
}
