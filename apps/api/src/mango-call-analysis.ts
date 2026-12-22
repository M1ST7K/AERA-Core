import { createHash, randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { AeraDatabase } from '@aera/db'
import {
  CALL_RECORDING_LEGAL_BASES,
  applyProviderEvent,
  defineCapabilities,
  workspacePermissionsForRole,
  workspaceRoleHasPermission,
  type Connection,
  type TelephonyRecordingAnalysis,
} from '@aera/domain'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { sql } from 'drizzle-orm'
import type { Context, Hono } from 'hono'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { CallAnalysisStore } from './call-analysis'
import { bearer, HttpError, type Env } from './http'
import {
  MANGO_OFFICE_PROVIDER_KEY,
  MangoOfficeError,
  mangoCredentials,
  mangoRecordingRef,
  parseMangoNotification,
  probeMangoCredentials,
  type MangoCallState,
  type MangoCallSummary,
  type MangoNotification,
} from './mango-office'

const MAX_SECRET_LENGTH = 512
const MAX_DISPLAY_NAME = 200
const MAX_WEBHOOK_BODY = 64 * 1024
const MANGO_CAPABILITIES = defineCapabilities({ webhooks: true })

type TelephonyPolicyRow = {
  owner_user_id: string | null
  recording_analysis: unknown
}

const rows = <T>(result: unknown): T[] =>
  Array.isArray(result)
    ? (result as T[])
    : Array.isArray((result as { rows?: T[] })?.rows)
      ? (result as { rows: T[] }).rows
      : []

function secret(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
  const trimmed = value.trim()
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (!trimmed || trimmed.length > MAX_SECRET_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
  }
  return trimmed
}

function displayName(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_DISPLAY_NAME) {
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
  }
  return trimmed
}

function recordingPolicy(value: unknown): TelephonyRecordingAnalysis | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const legalBasis = raw['legalBasis']
  const retentionDays = raw['retentionDays']
  const noticeConfirmedAt = raw['noticeConfirmedAt']
  if (
    !CALL_RECORDING_LEGAL_BASES.includes(legalBasis as TelephonyRecordingAnalysis['legalBasis']) ||
    typeof retentionDays !== 'number' ||
    !Number.isInteger(retentionDays) ||
    retentionDays < 1 ||
    retentionDays > 90 ||
    typeof noticeConfirmedAt !== 'string' ||
    !Number.isFinite(Date.parse(noticeConfirmedAt))
  ) {
    return null
  }
  return {
    legalBasis: legalBasis as TelephonyRecordingAnalysis['legalBasis'],
    retentionDays,
    noticeConfirmedAt,
  }
}

async function manageAccess(c: Context<Env>, auth: AuthService, runtime: IntegrationRuntime) {
  const { userId } = await auth.resolveAccess(bearer(c.req.header('authorization')))
  const workspaceId = c.req.param('workspaceId') ?? ''
  const membership = (await runtime.store.listMemberships(userId)).find(
    (item) => item.workspaceId === workspaceId && item.status === 'active',
  )
  if (!membership || !workspaceRoleHasPermission(membership.role, 'sales.manage')) {
    throw new HttpError(
      membership ? 403 : 404,
      membership ? 'PERMISSION_DENIED' : 'WORKSPACE_NOT_FOUND',
      membership ? 'errors.forbidden' : 'errors.workspaceNotFound',
    )
  }
  const repo = await runtime.store.forWorkspace(workspaceId)
  const workspace = await repo.getWorkspace()
  if ((workspace.status ?? 'active') !== 'active') {
    throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
  }
  return { userId, workspaceId, repo }
}

export async function upsertMangoConnection(input: {
  runtime: IntegrationRuntime
  workspaceId: string
  actorId: string
  name: string
  apiKey: string
  apiSalt: string
  now: Date
}): Promise<Connection> {
  const repo = await input.runtime.store.forWorkspace(input.workspaceId)
  const existing = (await repo.listConnections()).find(
    (item) =>
      item.providerKey === MANGO_OFFICE_PROVIDER_KEY && item.health.status !== 'disconnected',
  )
  const at = input.now.toISOString()
  const credentials = { apiKey: input.apiKey, apiSalt: input.apiSalt }
  if (existing) {
    await input.runtime.vault.put(
      repo,
      {
        workspaceId: input.workspaceId,
        connectionId: existing.id,
        providerKey: MANGO_OFFICE_PROVIDER_KEY,
      },
      credentials,
      at,
    )
    const updated: Connection = {
      ...existing,
      displayName: input.name,
      accountDescriptor: input.name,
      capabilities: MANGO_CAPABILITIES,
      health: { ...existing.health, status: 'healthy', errorCount: 0, lastApiSuccessAt: at },
    }
    await repo.saveConnection(updated)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: input.actorId,
      action: 'credential_changed',
      targetType: 'connection',
      targetId: existing.id,
      at,
      details: { providerKey: MANGO_OFFICE_PROVIDER_KEY },
    })
    return updated
  }

  const connections = await repo.listConnections()
  const connection: Connection = {
    id: `conn_${randomUUID()}`,
    workspaceId: input.workspaceId,
    kind: 'auxiliary',
    position: 100 + connections.length,
    providerKey: MANGO_OFFICE_PROVIDER_KEY,
    providerVersion: '1.0.0',
    displayName: input.name,
    accountDescriptor: input.name,
    category: 'sales',
    capabilities: MANGO_CAPABILITIES,
    health: { status: 'healthy', errorCount: 0, lastApiSuccessAt: at },
    createdAt: at,
  }
  const credential = input.runtime.vault.seal(
    {
      workspaceId: input.workspaceId,
      connectionId: connection.id,
      providerKey: MANGO_OFFICE_PROVIDER_KEY,
    },
    credentials,
    at,
  )
  return repo.createConnectionBundle({
    connection,
    credential,
    audit: {
      id: randomUUID(),
      actorId: input.actorId,
      action: 'connection_created',
      targetType: 'connection',
      targetId: connection.id,
      at,
      details: { providerKey: MANGO_OFFICE_PROVIDER_KEY, kind: 'auxiliary' },
    },
  })
}

/**
 * Writes one finished MANGO call into the sales call log, once per MANGO `entry_id`. The call
 * log is what «звонок без лида/сделки» reads; MANGO resends notifications, so a stored
 * idempotency marker makes a repeat a no-op.
 */
export async function logMangoCall(
  repo: Pick<WorkspaceRepository, 'runSales'>,
  connectionId: string,
  call: MangoCallSummary,
  at: Date,
  /** The PBX the call came from; MANGO unless a second PBX (Zadarma) logs through here. */
  source: { prefix: string; actor: string } = {
    prefix: 'mango',
    actor: 'integration:mango-office',
  },
): Promise<'logged' | 'duplicate'> {
  const key = `${source.prefix}_call_${createHash('sha256').update(`${connectionId}|${call.entryId}`).digest('hex').slice(0, 40)}`
  const now = at.toISOString()
  return repo.runSales(async (writer, audit) => {
    if (await writer.get(`idem_${key}`)) return 'duplicate'
    // The call belongs to whoever owns telephony in AERA; MANGO extensions are not AERA users.
    const telephony = await writer.get('telephony')
    const owner =
      telephony?.kind === 'telephony_config' && telephony.ownerId ? telephony.ownerId : source.actor
    await applyProviderEvent(
      {
        writer,
        audit,
        actorId: source.actor,
        now,
        origin: 'integration',
        permissions: workspacePermissionsForRole('owner'),
      },
      {
        type: 'call',
        subjectType: 'telephony_call',
        subjectId: `${source.prefix}:${key.slice(`${source.prefix}_call_`.length)}`,
        ownerUserId: owner,
        direction: call.direction,
        outcome: call.outcome,
        occurredAt: call.occurredAt,
        ...(call.durationSeconds !== null ? { durationSeconds: call.durationSeconds } : {}),
        ...(call.externalNumber ? { phone: call.externalNumber } : {}),
      },
    )
    await writer.insert({
      id: `idem_${key}`,
      kind: 'idempotency',
      status: 'stored',
      ownerId: null,
      subjectType: null,
      subjectId: null,
      currency: null,
      amountMinor: null,
      periodStart: null,
      periodEnd: null,
      searchText: '',
      createdAt: now,
      updatedAt: now,
      requestHash: key,
      responseStatus: 202,
      // Evidence for «звонок без сделки»: which MANGO call (entry_id) and connection this log
      // entry came from. Identifiers only; no number, recording or signature.
      responseBody: { logged: true, connectionId, entryId: call.entryId.slice(0, 200) },
    })
    return 'logged'
  })
}

export function registerMangoCallAnalysisRoutes(
  app: Hono<Env>,
  deps: {
    auth: AuthService
    runtime: IntegrationRuntime
    db: AeraDatabase
    callAnalysis: CallAnalysisStore
    now?: () => Date
    fetcher?: typeof fetch
    /** Public API origin (no path), so the cabinet can show the full webhook address. */
    publicBaseUrl?: string
    /** Receives live call states for the incoming-call pop-up. */
    live?: { record(workspaceId: string, event: MangoCallState): void }
  },
) {
  const now = deps.now ?? (() => new Date())
  const fetcher = deps.fetcher ?? fetch

  app.put('/workspaces/:workspaceId/telephony/mango', async (c) => {
    const access = await manageAccess(c, deps.auth, deps.runtime)
    const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!raw || Array.isArray(raw)) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    }
    const apiKey = secret(raw['apiKey'])
    const apiSalt = secret(raw['apiSalt'])
    const name = displayName(raw['displayName'] ?? 'MANGO OFFICE')
    const credentials = { apiKey, apiSalt }
    try {
      await probeMangoCredentials(credentials, fetcher)
    } catch (error) {
      const code = error instanceof MangoOfficeError ? error.code : 'MANGO_PROBE_FAILED'
      throw new HttpError(422, code, 'errors.validation')
    }
    const connection = await upsertMangoConnection({
      runtime: deps.runtime,
      workspaceId: access.workspaceId,
      actorId: access.userId,
      name,
      apiKey,
      apiSalt,
      now: now(),
    })
    const webhookPath = `/v1/webhooks/mango/${encodeURIComponent(access.workspaceId)}/${encodeURIComponent(connection.id)}`
    return c.json({
      provider: MANGO_OFFICE_PROVIDER_KEY,
      connectionId: connection.id,
      displayName: connection.displayName,
      status: connection.health.status,
      webhookPath,
      webhookUrl: deps.publicBaseUrl
        ? `${deps.publicBaseUrl.replace(/\/+$/, '')}${webhookPath}`
        : null,
    })
  })

  const webhook = async (c: Context<Env>) => {
    const workspaceId = c.req.param('workspaceId') ?? ''
    const connectionId = c.req.param('connectionId') ?? ''
    if (!workspaceId || !connectionId) return c.json({ accepted: false }, 404)
    let repo
    try {
      repo = await deps.runtime.store.forWorkspace(workspaceId)
    } catch {
      return c.json({ accepted: false }, 404)
    }
    const connection = await repo.getConnection(connectionId)
    if (
      !connection ||
      connection.providerKey !== MANGO_OFFICE_PROVIDER_KEY ||
      connection.health.status === 'disconnected'
    ) {
      return c.json({ accepted: false }, 404)
    }
    const body = await c.req.text()
    if (Buffer.byteLength(body, 'utf8') > MAX_WEBHOOK_BODY) {
      return c.json({ accepted: false }, 413)
    }
    const base = `/webhooks/mango/${encodeURIComponent(workspaceId)}/${encodeURIComponent(connectionId)}`
    const path = new URL(c.req.url).pathname
    const at = path.indexOf(base)
    const pathHint = at < 0 ? '' : path.slice(at + base.length)
    let notification: MangoNotification
    try {
      const credentials = mangoCredentials(
        await deps.runtime.vault.get(repo, { workspaceId, connectionId }),
      )
      notification = parseMangoNotification(body, credentials, pathHint)
    } catch (error) {
      const code = error instanceof MangoOfficeError ? error.code : 'MANGO_WEBHOOK_INVALID'
      return c.json({ accepted: false, code }, 401)
    }

    if (notification.kind === 'ignored') {
      return c.json({ accepted: true, logged: false, reason: notification.reason }, 202)
    }
    if (notification.kind === 'call') {
      deps.live?.record(workspaceId, notification.event)
      return c.json({ accepted: true, live: Boolean(deps.live) }, 202)
    }
    if (notification.kind === 'summary') {
      const result = await logMangoCall(repo, connectionId, notification.event, now())
      return c.json(
        { accepted: true, logged: result === 'logged', duplicate: result === 'duplicate' },
        202,
      )
    }
    const event = notification.event

    const [telephony] = rows<TelephonyPolicyRow>(
      await deps.db.execute(
        sql`SELECT owner_user_id, recording_analysis FROM sales_telephony_configs WHERE workspace_id=${workspaceId} AND id='telephony' LIMIT 1`,
      ),
    )
    const policy = recordingPolicy(telephony?.recording_analysis)
    if (!telephony?.owner_user_id || !policy) {
      return c.json({ accepted: true, queued: false, reason: 'recording_analysis_disabled' }, 202)
    }

    const externalCallId = `mango:${createHash('sha256').update(event.recordingId).digest('hex')}`
    const queued = await deps.callAnalysis.insertPending({
      id: `call_${randomUUID()}`,
      workspaceId,
      ownerUserId: telephony.owner_user_id,
      externalCallId,
      recordingUrl: mangoRecordingRef(workspaceId, connectionId, event.recordingId),
      dealId: null,
      legalBasis: policy.legalBasis,
      noticeConfirmedAt: policy.noticeConfirmedAt,
      retentionDays: policy.retentionDays,
      now: now(),
    })
    if (queued) {
      await repo.appendAudit({
        id: `aud_${randomUUID()}`,
        actorId: 'integration:mango-office',
        action: 'call_analysis_created',
        targetType: 'call_analysis',
        targetId: queued.id,
        at: now().toISOString(),
        details: {
          providerKey: MANGO_OFFICE_PROVIDER_KEY,
          connectionId,
          entryId: event.entryId.slice(0, 200),
        },
      })
    }
    return c.json({ accepted: true, queued: Boolean(queued), duplicate: !queued }, 202)
  }

  // MANGO appends `/events/<type>` to the configured address; the bare path stays for old setups.
  app.post('/webhooks/mango/:workspaceId/:connectionId', webhook)
  app.post('/webhooks/mango/:workspaceId/:connectionId/*', webhook)
}
