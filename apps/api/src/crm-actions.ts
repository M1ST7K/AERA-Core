import { randomUUID } from 'node:crypto'
import type { AmoTransport } from '@aera/connector-amocrm'
import type { EgressPolicy, RestTransport } from '@aera/connector-rest'
import type { OAuthClients } from '@aera/connector-sdk'
import type {
  CrmActionJournalDto,
  CrmActionPreviewDto,
  CrmActionResultDto,
  CrmUsersDto,
} from '@aera/contracts'
import type { DrizzleExternalWriteApprovalStore } from '@aera/db'
import type { AuditAction, Connection } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import type { Context, Hono } from 'hono'
import {
  CRM_ACTION_KINDS,
  crmGatewayFor,
  crmProviderKey,
  type CrmActionIntent,
  type CrmGateway,
  type ProviderAck,
} from './crm-action-gateways'
import {
  executeApprovedExternalWriteOnce,
  type TrustedExternalWrite,
} from './external-write-executor'
import {
  confirmReviewedExternalWrite,
  prepareReviewedExternalWrite,
  type ExternalWritePreviewAdapter,
  type ExternalWriteSelector,
} from './external-write-review'
import { HttpError, jsonObject, type Env } from './http'
import type { SourceRouteDeps } from './sources'

/**
 * Reviewed CRM actions (Core #348, ADR-023): first-party HTTP over the exact-action approval
 * ledger. Two requests, never one: `preview` reads the CRM and records an immutable proposal;
 * a later `confirm` from the same signed-in person re-reads the CRM, must reproduce the same
 * exact request digest, claims the proposal once and sends one provider request. Ask AERA, the
 * public MCP server and API keys cannot reach these routes: they need a website session.
 *
 * Off unless the server is started with a store (`AERA_CRM_WRITES_ENABLED`), so production
 * rollout stays a separate, reviewed step.
 */

export type CrmActionStore = Pick<
  DrizzleExternalWriteApprovalStore,
  'prepare' | 'get' | 'confirm' | 'claim' | 'settle' | 'reject'
>

export type CrmActionDeps = Pick<SourceRouteDeps, 'access' | 'now'> & {
  runtime: IntegrationRuntime
  store: CrmActionStore | undefined
  restEgress: EgressPolicy
  restTransport?: RestTransport | undefined
  amoTransport?: AmoTransport | undefined
  oauthClients?: OAuthClients | undefined
}

const ID = /^\d{1,20}$/
const PROPOSAL = /^[0-9a-f-]{36}$/
const HASH = /^[a-f0-9]{64}$/
const PIPELINE = /^(default|\d{1,20})$/
const STAGE = /^[A-Za-z0-9_]{1,64}$/

export type CrmPipelineDto = {
  id: string
  name: string
  stages: Array<{ id: string; name: string; state: string | null }>
}

/** The source's pipelines and stages as the last sync stored them; nothing is read live. */
export function crmPipelinesOf(connection: Connection): CrmPipelineDto[] {
  const raw = connection.config?.['pipelineCatalog']
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item): CrmPipelineDto[] => {
    const pipeline = item as Record<string, unknown> | null
    const id = pipeline?.['id']
    if (typeof id !== 'string' || !PIPELINE.test(id) || !Array.isArray(pipeline?.['stages']))
      return []
    const stages = (pipeline['stages'] as unknown[])
      .flatMap((value) => {
        const stage = value as Record<string, unknown> | null
        const stageId = stage?.['id']
        if (typeof stageId !== 'string' || !STAGE.test(stageId)) return []
        const order = typeof stage?.['order'] === 'number' ? stage['order'] : 0
        return [
          {
            id: stageId,
            name: typeof stage?.['name'] === 'string' ? stage['name'].slice(0, 120) : stageId,
            state: typeof stage?.['state'] === 'string' ? stage['state'] : null,
            order,
          },
        ]
      })
      .sort((a, b) => a.order - b.order)
      .map(({ order: _order, ...stage }) => stage)
    return [
      {
        id,
        name: typeof pipeline['name'] === 'string' ? pipeline['name'].slice(0, 120) : id,
        stages,
      },
    ]
  })
}
const MAX_TEXT = 256
const MAX_DUE_MS = 366 * 86_400_000
const JOURNAL_ACTIONS: ReadonlySet<AuditAction> = new Set([
  'crm_action_previewed',
  'crm_action_rejected',
  'crm_action_executed',
])

function invalid(field: string, code = 'INVALID'): never {
  throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { [field]: code })
}

/** The only accepted action shape; anything else is refused before any provider read. */
export function parseCrmActionIntent(raw: unknown, now: Date): CrmActionIntent {
  const body =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  if (!body) invalid('action', 'REQUIRED')
  const kind = body['kind']
  if (!(CRM_ACTION_KINDS as readonly unknown[]).includes(kind)) invalid('action.kind')
  const id = (key: string) => {
    const value = body[key]
    if (typeof value !== 'string' || !ID.test(value)) invalid(`action.${key}`)
    return value
  }
  const dealId = id('dealId')
  if (kind === 'change_stage') {
    const pipelineId = body['pipelineId']
    const stageId = body['stageId']
    if (typeof pipelineId !== 'string' || !PIPELINE.test(pipelineId)) invalid('action.pipelineId')
    if (typeof stageId !== 'string' || !STAGE.test(stageId)) invalid('action.stageId')
    return { kind, dealId, pipelineId, stageId }
  }
  const responsibleUserId = id('responsibleUserId')
  if (kind === 'change_assignee') return { kind, dealId, responsibleUserId }
  const text = body['text']
  // Plain text only: no control characters but a line break, and no template braces, so the
  // provider request is exactly what the person read in the preview.
  if (
    typeof text !== 'string' ||
    text.trim().length === 0 ||
    text.length > MAX_TEXT ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0009\u000b-\u001f\u007f]/.test(text) ||
    text.includes('{{') ||
    text.includes('}}')
  )
    invalid('action.text')
  const due = typeof body['dueAt'] === 'string' ? Date.parse(body['dueAt']) : NaN
  if (!Number.isFinite(due) || due <= now.getTime() || due - now.getTime() > MAX_DUE_MS)
    invalid('action.dueAt')
  return {
    kind: 'create_task',
    dealId,
    text,
    dueAt: new Date(due).toISOString(),
    responsibleUserId,
  }
}

const operationOf = (intent: CrmActionIntent) =>
  intent.kind === 'create_task' ? 'create' : 'update'
const targetOf = (intent: CrmActionIntent) => `deal:${intent.dealId}`

/**
 * Binds one gateway and one intent to the executor contract. `resolve` re-reads the CRM every
 * time, so a confirm after the deal changed produces a different digest and is refused.
 */
function adapterFor(
  gateway: CrmGateway,
  intent: CrmActionIntent,
  acks: ProviderAck[],
  pipelines: readonly CrmPipelineDto[] = [],
): ExternalWritePreviewAdapter & {
  send: (input: {
    write: Readonly<TrustedExternalWrite>
  }) => Promise<'succeeded' | 'failed' | 'unknown'>
} {
  return {
    async resolve(selector: Readonly<ExternalWriteSelector>) {
      const deal = await gateway.deal(intent.dealId)
      if (!deal) throw new Error('CRM_DEAL_NOT_FOUND')
      if (intent.kind === 'change_stage') {
        // Only a stage the source listed, in the deal's own pipeline, and not the current one.
        const pipeline = pipelines.find((item) => item.id === intent.pipelineId)
        if (!pipeline?.stages.some((stage) => stage.id === intent.stageId))
          throw new Error('CRM_STAGE_UNKNOWN')
        if (deal.pipelineId !== intent.pipelineId) throw new Error('CRM_STAGE_OTHER_PIPELINE')
        if (deal.stageId === intent.stageId) throw new Error('CRM_STAGE_UNCHANGED')
        return {
          write: {
            ...selector,
            expectedVersion: deal.version,
            request: gateway.request(intent),
          },
          changes: [{ field: 'deal.stage', before: deal.stageId, after: intent.stageId }],
          consequence: 'crm_actions.consequence.change_stage',
          irreversible: false,
        }
      }
      const user = await gateway.user(intent.responsibleUserId)
      if (user === 'not_found' || user === 'inactive') throw new Error('CRM_USER_UNAVAILABLE')
      const write: TrustedExternalWrite = {
        ...selector,
        expectedVersion: intent.kind === 'change_assignee' ? deal.version : null,
        request: gateway.request(intent),
      }
      if (intent.kind === 'change_assignee')
        return {
          write,
          changes: [
            {
              field: 'deal.responsible_user_id',
              before: deal.responsibleUserId,
              after: intent.responsibleUserId,
            },
          ],
          consequence: 'crm_actions.consequence.change_assignee',
          irreversible: false,
        }
      return {
        write,
        changes: [
          { field: 'task.text', before: null, after: intent.text },
          { field: 'task.due_at', before: null, after: intent.dueAt },
          { field: 'task.responsible_user_id', before: null, after: intent.responsibleUserId },
        ],
        consequence: 'crm_actions.consequence.create_task',
        irreversible: false,
      }
    },
    async verifyFresh(write) {
      const [deal, canWrite] = await Promise.all([gateway.deal(intent.dealId), gateway.canWrite()])
      return {
        // The route already resolved the session, an active membership with `crm.write` and an
        // active workspace; these re-checks are the provider's side.
        sessionActive: true,
        workspaceActive: true,
        canWriteWorkspace: true,
        providerHasWritePermission: canWrite,
        providerVersionMatches:
          deal !== null && (write.operation === 'create' || deal.version === write.expectedVersion),
      }
    },
    async send({ write }) {
      const ack = await gateway.send(write.request)
      acks.push(ack)
      return ack.outcome
    },
  }
}

export function registerCrmActionRoutes(app: Hono<Env>, deps: CrmActionDeps): void {
  const base = '/workspaces/:workspaceId/crm-actions'

  const enabled = () => {
    if (!deps.store) throw new HttpError(503, 'CRM_ACTIONS_DISABLED', 'errors.crmActionsDisabled')
    return deps.store
  }

  async function sourceOf(repo: WorkspaceRepository, connectionId: unknown) {
    if (typeof connectionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,100}$/.test(connectionId))
      invalid('connectionId')
    const connection = await repo.getConnection(connectionId)
    if (!connection || connection.health.status === 'disconnected')
      throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
    const gateway = crmGatewayFor(connection, {
      credentials: () =>
        deps.runtime.vault.get(repo, {
          workspaceId: repo.workspaceId,
          connectionId: connection.id,
        }),
      credentialStore: deps.runtime.credentialStore(repo, connection),
      oauthKey: `${repo.workspaceId}:${connection.id}`,
      now: deps.now,
      restEgress: deps.restEgress,
      restTransport: deps.restTransport,
      amoTransport: deps.amoTransport,
      oauthClients: deps.oauthClients,
    })
    if (!gateway) throw new HttpError(422, 'CRM_ACTION_UNSUPPORTED', 'errors.crmActionUnsupported')
    return { connection, gateway }
  }

  const selectorOf = (
    repo: WorkspaceRepository,
    actorId: string,
    connection: Connection,
    intent: CrmActionIntent,
  ): ExternalWriteSelector => ({
    workspaceId: repo.workspaceId,
    actorId,
    connectionId: connection.id,
    providerKey: crmProviderKey(connection) ?? '',
    operation: operationOf(intent),
    targetId: targetOf(intent),
  })

  const audit = (
    repo: WorkspaceRepository,
    actorId: string,
    action: AuditAction,
    proposalId: string,
    details: Record<string, string | number | boolean | null>,
  ) =>
    repo.appendAudit({
      id: randomUUID(),
      actorId,
      action,
      targetType: 'crm_action',
      targetId: proposalId,
      at: deps.now().toISOString(),
      details,
    })

  /** Which actions this source supports; no provider call. */
  app.get(`${base}/capabilities`, async (c) => {
    const { repo } = await deps.access(c, 'crm.read')
    const connection = await repo.getConnection(c.req.query('connectionId') ?? '')
    const supported =
      connection &&
      connection.health.status !== 'disconnected' &&
      (crmProviderKey(connection) === 'bitrix24' || crmProviderKey(connection) === 'amocrm')
    return c.json({
      enabled: deps.store !== undefined,
      kinds: supported ? [...CRM_ACTION_KINDS] : [],
      requiresConfirmation: true,
    })
  })

  /** The source's pipelines and stages, for a board grouped by the CRM's own stages. */
  app.get(`${base}/pipelines`, async (c) => {
    const { repo } = await deps.access(c, 'crm.read')
    const connectionId = c.req.query('connectionId') ?? ''
    if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(connectionId)) invalid('connectionId')
    const connection = await repo.getConnection(connectionId)
    if (!connection) throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
    c.header('Cache-Control', 'no-store, private')
    return c.json({ items: crmPipelinesOf(connection) })
  })

  /** Active CRM users for the responsible-person picker; read live, nothing is stored. */
  app.get(`${base}/users`, async (c) => {
    enabled()
    const { repo } = await deps.access(c, 'crm.write')
    const { gateway } = await sourceOf(repo, c.req.query('connectionId'))
    const users = await gateway.users()
    c.header('Cache-Control', 'no-store, private')
    return c.json<CrmUsersDto>({ available: users !== null, items: users ?? [] })
  })

  app.post(`${base}/preview`, async (c: Context<Env>) => {
    const store = enabled()
    const { repo } = await deps.access(c, 'crm.write')
    const actorId = c.get('userId') ?? ''
    const body = await jsonObject(c)
    const intent = parseCrmActionIntent(body['action'], deps.now())
    const { connection, gateway } = await sourceOf(repo, body['connectionId'])
    const review = await prepareReviewedExternalWrite({
      store,
      selector: selectorOf(repo, actorId, connection, intent),
      adapter: adapterFor(gateway, intent, [], crmPipelinesOf(connection)),
      now: deps.now,
    })
    if (!review) throw new HttpError(409, 'CRM_ACTION_NOT_ALLOWED', 'errors.crmActionNotAllowed')
    await audit(repo, actorId, 'crm_action_previewed', review.proposalId, {
      provider: review.providerKey,
      kind: intent.kind,
      connectionId: connection.id,
      // The person still confirms; the journal says Ask AERA suggested the action.
      origin: body['origin'] === 'ask_aera' ? 'ask_aera' : 'user',
    })
    c.header('Cache-Control', 'no-store, private')
    return c.json<CrmActionPreviewDto>({
      proposalId: review.proposalId,
      exactPayloadHash: review.exactPayloadHash,
      provider: review.providerKey,
      connectionId: review.connectionId,
      action: intent,
      changes: review.changes,
      consequence: review.consequence,
      presentedAt: review.presentedAt,
      expiresAt: review.expiresAt,
      executed: false,
    })
  })

  app.post(`${base}/:proposalId/confirm`, async (c: Context<Env>) => {
    const store = enabled()
    const { repo } = await deps.access(c, 'crm.write')
    const actorId = c.get('userId') ?? ''
    const proposalId = c.req.param('proposalId') ?? ''
    if (!PROPOSAL.test(proposalId))
      throw new HttpError(404, 'CRM_ACTION_NOT_FOUND', 'errors.notFound')
    const body = await jsonObject(c)
    const hash = body['exactPayloadHash']
    if (typeof hash !== 'string' || !HASH.test(hash)) invalid('exactPayloadHash')
    const intent = parseCrmActionIntent(body['action'], deps.now())
    const proposal = await store.get(repo.workspaceId, proposalId, actorId)
    if (!proposal) throw new HttpError(404, 'CRM_ACTION_NOT_FOUND', 'errors.notFound')
    const { connection, gateway } = await sourceOf(repo, proposal.connectionId)

    // Strictly later than the preview and than the confirmation (ADR-023 ordering), even when
    // both requests land in the same millisecond.
    let last = Date.parse(proposal.presentedAt)
    const later = () => {
      last = Math.max(deps.now().getTime(), last + 1)
      return new Date(last)
    }
    const confirmed = await confirmReviewedExternalWrite({
      store,
      workspaceId: repo.workspaceId,
      actorId,
      proposalId,
      exactPayloadHash: hash,
      authority: { sessionActive: true, workspaceActive: true, canWriteWorkspace: true },
      now: later,
    })
    if (!confirmed)
      throw new HttpError(409, 'CRM_ACTION_NOT_CONFIRMABLE', 'errors.crmActionNotConfirmable')

    const acks: ProviderAck[] = []
    const adapter = adapterFor(gateway, intent, acks, crmPipelinesOf(connection))
    const selector = selectorOf(repo, actorId, connection, intent)
    let outcome: 'blocked' | 'succeeded' | 'failed' | 'unknown'
    try {
      const fresh = await adapter.resolve(selector)
      outcome = (
        await executeApprovedExternalWriteOnce({
          store,
          proposalId,
          write: fresh.write,
          adapter,
          now: later,
        })
      ).status
    } catch {
      outcome = 'blocked'
    }
    const ack = acks[0] ?? null
    const verified = outcome === 'succeeded' && ack ? await gateway.readback(intent, ack) : null
    await audit(repo, actorId, 'crm_action_executed', proposalId, {
      provider: proposal.providerKey,
      kind: intent.kind,
      connectionId: connection.id,
      outcome,
      verified,
      providerStatus: ack?.httpStatus ?? null,
      errorCode: ack?.errorCode ?? null,
      createdId: ack?.createdId ?? null,
    })
    c.header('Cache-Control', 'no-store, private')
    const result: CrmActionResultDto = {
      proposalId,
      status: outcome,
      verified,
      errorCode: ack?.errorCode ?? (outcome === 'blocked' ? 'CRM_ACTION_BLOCKED' : null),
      // An unknown result is never retried: the person checks the CRM before a new action.
      needsReconciliation: outcome === 'unknown',
    }
    return c.json(result, outcome === 'blocked' ? 409 : 200)
  })

  app.post(`${base}/:proposalId/reject`, async (c) => {
    const store = enabled()
    const { repo } = await deps.access(c, 'crm.write')
    const actorId = c.get('userId') ?? ''
    const proposalId = c.req.param('proposalId') ?? ''
    if (!PROPOSAL.test(proposalId))
      throw new HttpError(404, 'CRM_ACTION_NOT_FOUND', 'errors.notFound')
    const rejected = await store.reject({ workspaceId: repo.workspaceId, proposalId, actorId })
    if (!rejected) throw new HttpError(409, 'CRM_ACTION_NOT_REJECTABLE', 'errors.conflict')
    await audit(repo, actorId, 'crm_action_rejected', proposalId, {})
    return c.json({ proposalId, status: 'rejected' })
  })

  /** Operation journal: who previewed, confirmed or rejected what, and what the CRM answered. */
  app.get(base, async (c) => {
    const { repo } = await deps.access(c, 'crm.read')
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 50) || 50))
    const entries = (await repo.listAudit())
      .filter((entry) => JOURNAL_ACTIONS.has(entry.action))
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, limit)
    c.header('Cache-Control', 'no-store, private')
    return c.json<CrmActionJournalDto>({
      items: entries.map((entry) => ({
        id: entry.id,
        proposalId: entry.targetId,
        event:
          entry.action === 'crm_action_previewed'
            ? 'previewed'
            : entry.action === 'crm_action_rejected'
              ? 'rejected'
              : 'executed',
        actorId: entry.actorId,
        at: entry.at,
        details: entry.details as CrmActionJournalDto['items'][number]['details'],
      })),
    })
  })
}
