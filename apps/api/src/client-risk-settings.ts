import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import {
  parseClientRiskRules,
  resolveClientRiskRules,
  workspaceRoleHasPermission,
  type ClientRiskRules,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'

export function registerClientRiskSettingsRoutes(
  app: Hono<Env>,
  deps: { auth: AuthService; store: TenantStore; now?: () => Date },
): void {
  const now = deps.now ?? (() => new Date())

  const access = async (c: Context<Env>, permission: WorkspacePermission) => {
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
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { repo, workspace, userId }
  }

  app.get('/workspaces/:workspaceId/client-risk/rules', async (c) => {
    const { workspace } = await access(c, 'workspace.read')
    return c.json({ rules: resolveClientRiskRules(workspace.clientRiskRules) })
  })

  app.patch('/workspaces/:workspaceId/client-risk/rules', async (c) => {
    const { repo, workspace, userId } = await access(c, 'workspace.update')
    const body = await jsonObject(c)
    if (!Object.prototype.hasOwnProperty.call(body, 'rules'))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { rules: 'REQUIRED' })

    const input = body['rules']
    let stored: ClientRiskRules | null = null
    if (input !== null) {
      const parsed = parseClientRiskRules(input, resolveClientRiskRules(workspace.clientRiskRules))
      if ('field' in parsed)
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
          [`rules.${parsed.field}`]: 'INVALID',
        })
      stored = parsed.rules
    }

    const updated = await repo.updateWorkspace({ clientRiskRules: stored })
    const rules = resolveClientRiskRules(updated.clientRiskRules)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: userId,
      action: 'workspace_changed',
      targetType: 'workspace',
      targetId: repo.workspaceId,
      at: now().toISOString(),
      details: { clientRiskRules: input === null ? null : JSON.stringify(rules) },
    })
    return c.json({ rules })
  })
}
