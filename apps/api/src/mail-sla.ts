import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import {
  computeMailSla,
  DEFAULT_MAIL_SLA_POLICY,
  OPEN_OUTCOME_STATES,
  parseMailSlaPolicy,
  workspaceRoleHasPermission,
  type MailActivity,
  type MailSlaPolicy,
  type MailSlaReport,
  type MailThread,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'

/** E-mail history the SLA looks at; older threads are out of scope. */
export const MAIL_SLA_LOOKBACK_DAYS = 30
const DAY = 86_400_000

export type MailSlaSource = {
  connectionId: string
  displayName: string
  status: string
  /** E-mails AERA has from this source in the window. */
  emails: number
}

export type MailSlaDto = Omit<MailSlaReport, 'threads'> & {
  computedAt: string
  timeZone: string
  isDefaultPolicy: boolean
  canManagePolicy: boolean
  threads: Array<MailThread & { dealLabel: string | null }>
  /** Sources that send e-mail metadata. Empty = no e-mail is synced, so there is no SLA at all. */
  sources: MailSlaSource[]
}

export async function loadMailSla(repo: WorkspaceRepository, at: Date) {
  const [records, connections, stored, workspace] = await Promise.all([
    repo.listRecords(),
    repo.listConnections(),
    repo.getMailSlaPolicy(),
    repo.getWorkspace(),
  ])
  const live = new Map(
    connections
      .filter((connection) => connection.health.status !== 'disconnected')
      .map((connection) => [connection.id, connection]),
  )
  const from = at.getTime() - MAIL_SLA_LOOKBACK_DAYS * DAY
  const deals = new Map<string, { label: string | null; closed: boolean }>()
  for (const record of records) {
    if (record.deleted || record.canonicalType !== 'opportunity') continue
    deals.set(`${record.connectionId}|${record.source.providerEntityId}`, {
      label: record.attributes.displayLabel ?? null,
      // Unknown state is not "closed": only a known won/lost/cancelled deal is excluded.
      closed:
        !!record.state && record.state !== 'unknown' && !OPEN_OUTCOME_STATES.includes(record.state),
    })
  }
  const activities: MailActivity[] = []
  const perSource = new Map<string, number>()
  for (const record of records) {
    if (record.deleted || record.canonicalType !== 'communication') continue
    if (!live.has(record.connectionId)) continue
    const direction = record.attributes.messageDirection
    if (direction !== 'incoming' && direction !== 'outgoing') continue
    const atMs = Date.parse(record.occurredAt)
    if (!Number.isFinite(atMs) || atMs < from) continue
    perSource.set(record.connectionId, (perSource.get(record.connectionId) ?? 0) + 1)
    activities.push({
      id: record.id,
      connectionId: record.connectionId,
      dealRef: record.relations.outcome?.providerEntityId ?? null,
      direction,
      at: record.occurredAt,
      ...(record.attributes.closedWithoutReply ? { closedWithoutReply: true } : {}),
    })
  }
  const closedDeals = new Set([...deals].filter(([, deal]) => deal.closed).map(([key]) => key))
  const policy = stored?.policy ?? DEFAULT_MAIL_SLA_POLICY
  const report = computeMailSla({
    activities,
    policy,
    timeZone: workspace.timezone,
    now: at,
    closedDeals,
  })
  const sources: MailSlaSource[] = [...live.values()]
    .filter((connection) => connection.capabilities.communications || perSource.has(connection.id))
    .map((connection) => ({
      connectionId: connection.id,
      displayName: connection.displayName,
      status: connection.health.status,
      emails: perSource.get(connection.id) ?? 0,
    }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName))
  return {
    report,
    sources,
    timeZone: workspace.timezone,
    isDefaultPolicy: !stored,
    dealLabel: (thread: MailThread) =>
      thread.dealRef
        ? (deals.get(`${thread.connectionId}|${thread.dealRef}`)?.label ?? null)
        : null,
  }
}

export function registerMailSlaRoutes(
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

  app.get('/workspaces/:workspaceId/mail-sla', async (c) => {
    const { role, repo } = await member(c, 'sales.read')
    const at = now()
    const result = await loadMailSla(repo, at)
    const { threads, ...summary } = result.report
    c.header('Cache-Control', 'no-store')
    return c.json<MailSlaDto>({
      ...summary,
      computedAt: at.toISOString(),
      timeZone: result.timeZone,
      isDefaultPolicy: result.isDefaultPolicy,
      canManagePolicy: workspaceRoleHasPermission(role, 'sales.manage'),
      threads: threads.map((thread) => ({ ...thread, dealLabel: result.dealLabel(thread) })),
      sources: result.sources,
    })
  })

  app.get('/workspaces/:workspaceId/mail-sla/policy', async (c) => {
    const { repo } = await member(c, 'sales.read')
    const stored = await repo.getMailSlaPolicy()
    return c.json({
      policy: stored?.policy ?? DEFAULT_MAIL_SLA_POLICY,
      isDefaultPolicy: !stored,
      updatedAt: stored?.updatedAt ?? null,
    })
  })

  app.put('/workspaces/:workspaceId/mail-sla/policy', async (c) => {
    const { userId, repo } = await member(c, 'sales.manage')
    const policy: MailSlaPolicy | null = parseMailSlaPolicy(await jsonObject(c))
    if (!policy)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { policy: 'INVALID' })
    const at = now().toISOString()
    await repo.setMailSlaPolicy({ policy, updatedBy: userId, updatedAt: at })
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId: userId,
      action: 'mail_sla_policy_changed',
      targetType: 'mail_sla_policy',
      targetId: repo.workspaceId,
      at,
      details: {
        targetMinutes: String(policy.targetMinutes),
        days: policy.hours.days.join(','),
        hours: `${policy.hours.startHour}-${policy.hours.endHour}`,
      },
    })
    return c.json({ policy, isDefaultPolicy: false, updatedAt: at })
  })
}
