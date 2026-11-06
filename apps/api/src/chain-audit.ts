import type { AuthService } from '@aera/auth'
import { workspaceRoleHasPermission } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { chainAuditWorkspace } from '@aera/semantic-layer'
import type { Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'

export const CHAIN_AUDIT_DAYS = { min: 7, max: 365, default: 30 } as const

/** «Аудит сквозной цепочки» (#365): a data-quality signal, read-only, never a revenue number. */
export function registerChainAuditRoutes(
  app: Hono<Env>,
  deps: { auth: AuthService; store: TenantStore; now?: () => Date },
): void {
  const now = deps.now ?? (() => new Date())
  app.get('/workspaces/:workspaceId/chain-audit', async (c) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId && item.status === 'active',
    )
    if (!membership) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, 'sales.read'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: 'sales.read' })
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    const raw = Number(c.req.query('days'))
    const days =
      Number.isInteger(raw) && raw >= CHAIN_AUDIT_DAYS.min && raw <= CHAIN_AUDIT_DAYS.max
        ? raw
        : CHAIN_AUDIT_DAYS.default
    const at = now()
    c.header('Cache-Control', 'no-store')
    return c.json({
      signal: 'chain_audit',
      days,
      computedAt: at.toISOString(),
      ...(await chainAuditWorkspace(repo, { now: at, days })),
    })
  })
}
