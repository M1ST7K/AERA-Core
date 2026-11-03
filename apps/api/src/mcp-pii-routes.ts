import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { McpPiiSettingsStore } from '@aera/db'
import { DEFAULT_MCP_PII_POLICY, parseMcpPiiPolicy } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'

export type McpPiiRouteDeps = {
  auth: AuthService
  store: TenantStore
  pii: McpPiiSettingsStore
  now?: () => Date
}

export function registerMcpPiiRoutes(app: Hono<Env>, deps: McpPiiRouteDeps): void {
  const now = deps.now ?? (() => new Date())

  const manage = async (c: Context<Env>, mode: 'read' | 'write') => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (candidate) => candidate.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (mode === 'write' && membership.role !== 'owner' && membership.role !== 'admin')
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { workspaceId, actorId: userId, repo }
  }

  app.get('/workspaces/:workspaceId/mcp/pii', async (c) => {
    const { workspaceId } = await manage(c, 'read')
    const stored = await deps.pii.get(workspaceId)
    return c.json({
      workspaceId,
      fields: stored ?? DEFAULT_MCP_PII_POLICY,
      source: stored ? ('workspace' as const) : ('default' as const),
    })
  })

  app.put('/workspaces/:workspaceId/mcp/pii', async (c) => {
    const { workspaceId, actorId, repo } = await manage(c, 'write')
    const body = await jsonObject(c)
    const parsed = parseMcpPiiPolicy(body['fields'])
    if ('field' in parsed) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        [parsed.field]: parsed.code,
      })
    }
    const at = now().toISOString()
    await deps.pii.set(workspaceId, parsed, actorId, at)
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId,
      action: 'mcp.pii_settings_changed',
      targetType: 'mcp_pii',
      targetId: workspaceId,
      at,
      details: {
        email: parsed.email,
        phone: parsed.phone,
        name: parsed.name,
        notes: parsed.notes,
        contactId: parsed.contactId,
      },
    })
    return c.json({ workspaceId, fields: parsed, source: 'workspace' as const })
  })
}
