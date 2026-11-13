import type { AuditEntry, WorkspacePermission, WorkspaceRole } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import type { Env } from './http'
import { isSecurityAdminAuditAction, parsePageWindow } from './sources'

/**
 * Cabinet audit journal (feature 3): every entry is either a security event (sign-in, access,
 * roles, keys, connections and credentials) or a data change (records, mappings, imports, CRM
 * actions, settings), and says who did it: a person, Ask AERA, automation, or an external
 * integration (API key / connected AI assistant). Details never carry secrets.
 */

export type AuditCategory = 'security' | 'data'
export type AuditActorKind = 'human' | 'ask_aera' | 'automation' | 'integration'

const EXTRA_SECURITY = new Set<string>([
  'connection_paused',
  'connection_resumed',
  'mcp.pii_settings_changed',
  'two_factor_changed',
  'password_changed',
  'session_revoked',
])

export function auditCategory(action: string): AuditCategory {
  return isSecurityAdminAuditAction(action as AuditEntry['action']) || EXTRA_SECURITY.has(action)
    ? 'security'
    : 'data'
}

const AUTOMATION_ACTORS =
  /^(system|webhook|automation|workflow|scheduler|worker)(:|$)|^integration:/

export function auditActorKind(
  entry: Pick<AuditEntry, 'actorId' | 'action' | 'details'>,
): AuditActorKind {
  const origin = entry.details?.['origin']
  if (
    origin === 'ask_aera' ||
    entry.actorId.startsWith('ask-aera') ||
    entry.action.startsWith('ask_aera')
  )
    return 'ask_aera'
  if (origin === 'automation' || origin === 'workflow' || AUTOMATION_ACTORS.test(entry.actorId))
    return 'automation'
  if (/^(api-key|mcp-oauth|buyer):/.test(entry.actorId) || entry.action.endsWith('.mcp_call'))
    return 'integration'
  return 'human'
}

const SECRET_KEY = /token|secret|password|credential|authorization|cookie|otp/i

export function safeAuditDetails(
  details: AuditEntry['details'] | undefined,
): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {}
  for (const [key, value] of Object.entries(details ?? {}).slice(0, 20)) {
    if (SECRET_KEY.test(key)) continue
    out[key] = typeof value === 'string' ? value.slice(0, 200) : value
  }
  return out
}

type Access = (
  c: Context<Env>,
  permission?: WorkspacePermission,
) => Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>

export function registerAuditLogRoutes(app: Hono<Env>, deps: { access: Access }) {
  app.get('/workspaces/:workspaceId/audit-log', async (c) => {
    const { repo } = await deps.access(c, 'workspace.update')
    const { limit, offset } = parsePageWindow(c.req.query('limit'), c.req.query('offset'))
    const category = c.req.query('category')
    const actor = c.req.query('actor')
    const all = (await repo.listAudit()).map((entry) => ({
      entry,
      category: auditCategory(entry.action),
      actorKind: auditActorKind(entry),
    }))
    const counts = {
      security: all.filter((e) => e.category === 'security').length,
      data: all.filter((e) => e.category === 'data').length,
      human: all.filter((e) => e.actorKind === 'human').length,
      ask_aera: all.filter((e) => e.actorKind === 'ask_aera').length,
      automation: all.filter((e) => e.actorKind === 'automation').length,
      integration: all.filter((e) => e.actorKind === 'integration').length,
    }
    const filtered = all
      .filter((e) =>
        category === 'security' || category === 'data' ? e.category === category : true,
      )
      .filter((e) =>
        actor === 'human' ||
        actor === 'ask_aera' ||
        actor === 'automation' ||
        actor === 'integration'
          ? e.actorKind === actor
          : true,
      )
      .sort((a, b) => b.entry.at.localeCompare(a.entry.at) || b.entry.id.localeCompare(a.entry.id))
    c.header('Cache-Control', 'no-store, private')
    return c.json({
      items: filtered.slice(offset, offset + limit).map(({ entry, category, actorKind }) => ({
        id: entry.id,
        at: entry.at,
        action: entry.action,
        category,
        actorKind,
        actorId: actorKind === 'human' ? entry.actorId : null,
        targetType: entry.targetType,
        targetId: entry.targetId,
        details: safeAuditDetails(entry.details),
      })),
      total: filtered.length,
      counts,
      limit,
      offset,
    })
  })
}
