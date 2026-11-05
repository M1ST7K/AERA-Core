import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { WorkspaceApiKeyScope } from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { API_KEY_SCOPES, type WorkspaceApiKeyService } from './api-keys'
import { bearer, HttpError, jsonObject, stringField, type Env } from './http'

const SCOPE_SET = new Set<string>(API_KEY_SCOPES)
const KEY_ID = /^[0-9a-f-]{36}$/i

export type ApiKeyRouteDeps = {
  auth: AuthService
  store: TenantStore
  keys: WorkspaceApiKeyService
  now?: () => Date
}

/** Owner or admin of an active workspace: who may hand out machine credentials. */
export function workspaceManager(deps: Pick<ApiKeyRouteDeps, 'auth' | 'store'>) {
  return async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (candidate) => candidate.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (membership.role !== 'owner' && membership.role !== 'admin')
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { workspaceId, actorId: userId, repo }
  }
}

export function registerApiKeyRoutes(app: Hono<Env>, deps: ApiKeyRouteDeps): void {
  const now = deps.now ?? (() => new Date())
  const manage = workspaceManager(deps)

  app.get('/workspaces/:workspaceId/api-keys', async (c) => {
    const { workspaceId } = await manage(c)
    return c.json({ workspaceId, items: await deps.keys.list(workspaceId) })
  })

  app.post('/workspaces/:workspaceId/api-keys', async (c) => {
    const { workspaceId, actorId, repo } = await manage(c)
    const body = await jsonObject(c)
    const name = stringField(body, 'name', { max: 80 })?.trim() ?? ''
    const rawScopes = body['scopes']
    if (!name)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { name: 'REQUIRED' })
    if (
      !Array.isArray(rawScopes) ||
      rawScopes.length < 1 ||
      rawScopes.length > API_KEY_SCOPES.length
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { scopes: 'INVALID' })
    const scopes = [...new Set(rawScopes)]
    if (scopes.some((scope) => typeof scope !== 'string' || !SCOPE_SET.has(scope)))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { scopes: 'INVALID' })

    const created = await deps.keys.create({
      workspaceId,
      name,
      scopes: scopes as WorkspaceApiKeyScope[],
      createdBy: actorId,
    })
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId,
      action: 'api_key.created',
      targetType: 'api_key',
      targetId: created.id,
      at: now().toISOString(),
      details: { prefix: created.prefix, scopes: created.scopes.join(',') },
    })
    return c.json(created, 201)
  })

  app.delete('/workspaces/:workspaceId/api-keys/:keyId', async (c) => {
    const { workspaceId, actorId, repo } = await manage(c)
    const keyId = c.req.param('keyId')
    if (!KEY_ID.test(keyId))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { keyId: 'INVALID' })
    const revoked = await deps.keys.revoke(workspaceId, keyId)
    if (!revoked) throw new HttpError(404, 'API_KEY_NOT_FOUND', 'errors.notFound')
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId,
      action: 'api_key.revoked',
      targetType: 'api_key',
      targetId: keyId,
      at: now().toISOString(),
      details: {},
    })
    return c.body(null, 204)
  })
}
