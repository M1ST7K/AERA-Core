import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  applyProviderEvent,
  executeSalesCommand,
  readSalesSection,
  SalesCommandError,
  workspacePermissionsForRole,
  type CommandBody,
  type SalesDocument,
  type TelephonyConfigDocument,
  type WorkspacePermission,
  type WorkspaceRole,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import type { CallRecordingQueue, QueueRecordingResult } from './call-analysis'
import { HttpError, jsonObject, type Env } from './http'

const CLIENT_ACTIONS = new Set([
  'save_mailbox',
  'save_template',
  'save_exclusion',
  'preview_message',
  'queue_message',
  'release_dispatch',
  'save_conversation',
  'assign_conversation',
  'close_conversation',
  'record_chat_message',
  'close_due_conversations',
  'save_telephony',
  'save_recording_analysis',
  'log_call',
  'save_sequence',
  'preview_sequence',
  'enroll_sequence',
  'unenroll_sequence',
  'run_due_steps',
  'save_meeting',
  'cancel_meeting',
  'mark_due_reminders',
  'save_playbook',
  'run_playbook_step',
  'save_score_rule',
  'apply_score',
  'save_goal',
  'save_forecast_item',
  'commit_forecast',
  'send_message',
])

const PREVIEW = new Set(['preview_message', 'preview_sequence'])

export type SalesMail = (input: {
  workspaceId: string
  from: string
  to: string
  subject: string
  text: string
  replyTo?: string
  /** A calendar invite sent as invite.ics (text/calendar). */
  calendar?: { method: 'REQUEST' | 'CANCEL'; ics: string }
}) => Promise<{ acceptanceId: string }>

class CachedSalesResponse extends Error {
  constructor(
    readonly status: number,
    readonly responseBody: unknown,
  ) {
    super('CACHED')
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function tokenMatches(stored: unknown, token: string): boolean {
  if (typeof stored !== 'string' || !token) return false
  const actual = Buffer.from(sha256(token))
  const expected = Buffer.from(stored)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function publicBody(value: CommandBody) {
  const { dispatch: _dispatch, ...rest } = value
  return { ...rest, sent: value.sent === true && typeof value.auditEventId === 'string' }
}

function mapSalesError(error: unknown): never {
  if (error instanceof CachedSalesResponse) throw error
  if (error instanceof SalesCommandError) {
    throw new HttpError(
      error.status,
      error.code,
      error.status === 403 ? 'errors.forbidden' : 'errors.invalidBody',
    )
  }
  if (
    error instanceof Error &&
    (error.message === 'SALES_EXISTS' || error.message === 'SALES_MISSING')
  ) {
    throw new HttpError(409, error.message, 'errors.invalidBody')
  }
  throw error
}

async function replay(
  writer: { get(id: string): Promise<SalesDocument | null> },
  key: string,
  requestHash: string,
) {
  const existing = await writer.get(`idem_${key}`)
  if (!existing) return
  if (existing.kind !== 'idempotency') return
  if (existing.requestHash !== requestHash) throw new SalesCommandError(409, 'IDEMPOTENCY_CONFLICT')
  throw new CachedSalesResponse(existing.responseStatus ?? 200, existing.responseBody)
}

async function remember(
  writer: { insert(record: SalesDocument): Promise<void> },
  key: string,
  requestHash: string,
  status: number,
  responseBody: unknown,
  now: string,
) {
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
    requestHash,
    responseStatus: status,
    responseBody,
  })
}

/**
 * A call event may carry a recording link. It is analysed only when the owner switched recording
 * analysis on in the telephony settings; the call itself is logged either way.
 */
async function queueRecording(
  deps: { recordings?: CallRecordingQueue; now: () => Date },
  workspaceId: string,
  telephony: TelephonyConfigDocument | null,
  body: Record<string, unknown>,
): Promise<QueueRecordingResult | 'off' | null> {
  const url = body['recordingUrl']
  if (body['type'] !== 'call' || typeof url !== 'string' || !url.trim()) return null
  if (!deps.recordings || !telephony?.recordingAnalysis || !telephony.ownerId) return 'off'
  const external = body['externalCallId']
  const deal = body['dealId']
  const durationSeconds = body['durationSeconds']
  const durationMsRaw = body['durationMs']
  let durationMs: number | null = null
  if (typeof durationMsRaw === 'number' && Number.isFinite(durationMsRaw) && durationMsRaw >= 0)
    durationMs = Math.round(durationMsRaw)
  else if (
    typeof durationSeconds === 'number' &&
    Number.isFinite(durationSeconds) &&
    durationSeconds >= 0
  )
    durationMs = Math.round(durationSeconds * 1000)
  const outcome = typeof body['outcome'] === 'string' ? body['outcome'] : null
  return deps.recordings.queue({
    workspaceId,
    ownerUserId: telephony.ownerId,
    externalCallId:
      typeof external === 'string' && external.trim()
        ? external.trim()
        : `url:${createHash('sha256').update(url.trim()).digest('hex').slice(0, 40)}`,
    recordingUrl: url.trim(),
    dealId: typeof deal === 'string' && deal.trim() ? deal.trim() : null,
    analysis: telephony.recordingAnalysis,
    now: deps.now(),
    durationMs,
    outcome,
  })
}

export function registerSalesRoutes(
  app: Hono<Env>,
  deps: {
    access: (
      c: Context<Env>,
      permission: WorkspacePermission,
    ) => Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>
    openWorkspace: (workspaceId: string) => Promise<WorkspaceRepository>
    now: () => Date
    mail?: SalesMail
    isFrozen?: (workspaceId: string) => Promise<boolean>
    recordings?: CallRecordingQueue
  },
) {
  app.get('/workspaces/:workspaceId/sales-operations', async (c) => {
    const { repo, role } = await deps.access(c, 'sales.read')
    const limitRaw = Number(c.req.query('limit') ?? '20')
    const limit = Number.isInteger(limitRaw) ? Math.min(Math.max(limitRaw, 1), 50) : 20
    try {
      const section = await repo.runSales((writer) =>
        readSalesSection(
          writer,
          {
            section: c.req.query('section') ?? 'communications',
            kind: c.req.query('kind') ?? null,
            cursor: c.req.query('cursor') ?? null,
            q: c.req.query('q') ?? null,
            status: c.req.query('status') ?? null,
            ownerId: c.req.query('ownerId') ?? null,
            periodStart: c.req.query('periodStart') ?? null,
            periodEnd: c.req.query('periodEnd') ?? null,
            limit,
          },
          deps.now().toISOString(),
        ),
      )
      return c.json({
        ...section,
        permissions: workspacePermissionsForRole(role).filter((item) => item.startsWith('sales.')),
      })
    } catch (error) {
      mapSalesError(error)
    }
  })

  app.post('/workspaces/:workspaceId/sales-operations', async (c) => {
    const raw = await c.req.text()
    let parsed: Record<string, unknown>
    try {
      const value: unknown = JSON.parse(raw)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid')
      parsed = value as Record<string, unknown>
    } catch {
      throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody')
    }
    const action = parsed['action']
    if (typeof action !== 'string' || !CLIENT_ACTIONS.has(action)) {
      throw new HttpError(400, 'INVALID_ACTION', 'errors.invalidBody')
    }
    const permission: WorkspacePermission = PREVIEW.has(action) ? 'sales.read' : 'sales.write'
    const { repo, role } = await deps.access(c, permission)
    const key = c.req.header('idempotency-key')?.trim()
    if (!PREVIEW.has(action) && (!key || key.length > 128)) {
      throw new HttpError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'errors.invalidBody')
    }
    const now = deps.now().toISOString()
    const ctxBase = {
      actorId: c.get('userId'),
      now,
      origin: 'user' as const,
      permissions: workspacePermissionsForRole(role),
    }
    const requestHash = sha256(raw)
    try {
      if (action === 'send_message') {
        const begun = await repo.runSales(async (writer, audit) => {
          await replay(writer, key!, requestHash)
          return executeSalesCommand(
            { ...ctxBase, writer, audit },
            {
              ...parsed,
              action: 'begin_send',
              origin: 'user',
              transportConfigured: Boolean(deps.mail),
            },
          )
        })
        if (!begun.body.dispatch) {
          const visible = publicBody(begun.body)
          await repo.runSales(async (writer) => {
            await remember(writer, key!, requestHash, begun.status, visible, now)
          })
          return c.json(visible, begun.status)
        }
        const dispatch = begun.body.dispatch
        let outcome: Record<string, unknown>
        try {
          const from = await repo.runSales(async (writer) => {
            const message = await writer.get(dispatch.messageId)
            if (!message || message.kind !== 'message' || !message.mailboxId) {
              throw new Error('sales message mailbox is unavailable')
            }
            const mailbox = await writer.get(message.mailboxId)
            if (!mailbox || mailbox.kind !== 'mailbox' || !mailbox.address) {
              throw new Error('sales message sender is unavailable')
            }
            return mailbox.address
          })
          const accepted = await deps.mail?.({
            workspaceId: c.req.param('workspaceId'),
            from,
            to: dispatch.to,
            subject: dispatch.subject,
            text: dispatch.text,
          })
          outcome = accepted
            ? { accepted: true, acceptanceId: accepted.acceptanceId }
            : { accepted: false, reason: 'transport_unavailable' }
        } catch {
          outcome = { accepted: false, reason: 'transport_rejected' }
        }
        const finished = await repo.runSales(async (writer, audit) => {
          const result = await executeSalesCommand(
            { ...ctxBase, writer, audit },
            { action: 'finish_send', origin: 'user', messageId: dispatch.messageId, ...outcome },
          )
          const visible = publicBody(result.body)
          await remember(writer, key!, requestHash, result.status, visible, now)
          return visible
        })
        return c.json(finished)
      }

      if (action === 'save_telephony') {
        const token = randomBytes(32).toString('base64url')
        const result = await repo.runSales(async (writer, audit) => {
          await replay(writer, key!, requestHash)
          const saved = await executeSalesCommand(
            { ...ctxBase, writer, audit },
            { ...parsed, origin: 'user', tokenHash: sha256(token) },
          )
          const exposed = { ...publicBody(saved.body), telephonyToken: token }
          await remember(
            writer,
            key!,
            requestHash,
            saved.status,
            { ...publicBody(saved.body), telephonyToken: null },
            now,
          )
          return exposed
        })
        return c.json(result)
      }

      const result = await repo.runSales(async (writer, audit) => {
        if (key) await replay(writer, key, requestHash)
        const saved = await executeSalesCommand({ ...ctxBase, writer, audit }, parsed)
        const visible = publicBody(saved.body)
        if (key) await remember(writer, key, requestHash, saved.status, visible, now)
        return visible
      })
      return c.json(result)
    } catch (error) {
      if (error instanceof CachedSalesResponse) {
        return c.json(error.responseBody, error.status === 409 ? 409 : 200)
      }
      mapSalesError(error)
    }
  })

  app.post('/workspaces/:workspaceId/sales-operations/provider-events', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    let repo: WorkspaceRepository
    try {
      repo = await deps.openWorkspace(workspaceId)
    } catch {
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    }
    if (await deps.isFrozen?.(workspaceId)) {
      throw new HttpError(409, 'WORKSPACE_FROZEN', 'errors.forbidden')
    }
    const body = await jsonObject(c)
    const token = c.req.header('x-aera-sales-token') ?? ''
    let telephony = null as TelephonyConfigDocument | null
    try {
      const result = await repo.runSales(async (writer, audit) => {
        const config = await writer.get('telephony')
        if (
          !config ||
          config.kind !== 'telephony_config' ||
          !tokenMatches(config.tokenHash, token)
        ) {
          throw new HttpError(401, 'WEBHOOK_SIGNATURE_INVALID', 'errors.webhookSignature')
        }
        telephony = config
        return applyProviderEvent(
          {
            writer,
            audit,
            actorId: 'webhook',
            now: deps.now().toISOString(),
            origin: 'integration',
            permissions: workspacePermissionsForRole('owner'),
          },
          body,
        )
      })
      const recording = await queueRecording(deps, workspaceId, telephony, body)
      return c.json({ ...publicBody(result.body), ...(recording ? { recording } : {}) })
    } catch (error) {
      if (error instanceof HttpError) throw error
      mapSalesError(error)
    }
  })
}
