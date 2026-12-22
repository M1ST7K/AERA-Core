import type { AuthService } from '@aera/auth'
import type {
  AskAeraHistoryDto,
  AskAeraLocale,
  AskAeraResponseDto,
  AskBlockDto,
  AskModelViewDto,
  AskNoticedDigestDto,
  AskNoticedDto,
  AskPendingActionDto,
} from '@aera/contracts/ask-aera'
import type { WorkspaceEntitlementsDto } from '@aera/contracts/entitlements'
import type { WorkspaceSubscriptionDto } from '@aera/contracts/subscription'
import {
  isRegistrationTrialClock,
  isWorkspaceFrozen,
  projectRegistrationTrial,
  resolveEffectiveAccess,
  resolveProductAccess,
  workspaceRoleHasPermission,
  type AiRequestMeter,
  type AiSpendLedger,
  type AskAeraHistoryStore,
  type AskPendingActionRecord,
  type AskPendingActionStore,
  type BillingReader,
  type ForecastSnapshotStore,
  type FreeAccessLifecycle,
  type InsightStateStore,
  type OnboardingReader,
  type RateWindowStore,
  type WorkspacePermission,
  type WorkspaceRole,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { createHash, randomUUID } from 'node:crypto'
import { answerWorkspaceQuestion, openQuestionFacts, type AskAeraQuestionContext } from './ask-aera'
import type { AskCrmReader } from './ask-aera-crm-facts'
import {
  answerOpenWithCloudRu,
  completeAgentJsonWithCloudRu,
  asksAboutAssistantOrigin,
  assistantIdentityAnswer,
  cloudRuFoundationModelsConfigFromEnv,
  type CloudRuFoundationModelsConfig,
  type LlmUsage,
} from './gigachat'
import { registerPaymentCheckRoutes } from './payment-check'
import { isProductSalesRankingQuestion, moyskladCatalogQuestion } from './ask-aera-product-coverage'
import { stockQuestion } from './ask-aera'
import {
  ASK_MODEL_VIEW_DEFAULT,
  runAskAgent,
  type AskAgentModel,
  type AskModelView,
} from './ask-agent/agent'
import {
  detectNoticed,
  noticedDigestAvailable,
  noticedDigestDto,
  noticedInputsFromExecutor,
  readNoticedDigest,
  writeNoticedDigest,
} from './ask-agent/noticed'
import {
  ASK_SEND_MAX_RECIPIENTS,
  ASK_SEND_TOOLS,
  ASK_WRITE_TOOLS,
  createLoopbackExecutor,
  executeAskSend,
  executeAskWrite,
  type AskSendTool,
  type AskWriteTool,
} from './ask-agent/executor'
import {
  askActionTtlFor,
  parseAskSendIntent,
  parseAskWriteIntent,
  proposeAskAction,
  proposeAskSend,
  reviseAskAction,
  type AskActionProposal,
} from './ask-agent/agent'
import { scopedRecipientContacts } from './ask-aera-crm-facts'
import { historyTextWithAttachments, parseAskAttachments } from './ask-aera-attachments'
import { isExternalWriteRequest, namesOutsideSystem } from './external-write-policy'
import { ASK_CRM_ACTIONS, ASK_CRM_PROPOSAL_TTL_MS } from './ask-crm-actions'
import type { AskProductFactsReader } from './ask-aera-product-facts'
import {
  canRunAskReadTool,
  isAskReadTool,
  permittedAskReadTools,
  runAskReadTool,
} from './ask-aera-tools'
import { validAskRecordAggregateArgs, type AskRecordAggregateArgs } from './ask-aera-data-tools'
import { validAskTimelineArgs, type AskTimelineArgs } from './ask-aera-timeline'
import {
  validMoyskladNativeToolArgs,
  type AskMoyskladNativeToolArgs,
} from './ask-aera-moysklad-native'
import { askRestNativeQuestion } from './ask-aera-source-native-question'
import { askConsentedRecordDetailQuestion } from './ask-aera-consented-details'
import {
  safeAskRestResource,
  validAskRestResourceArgs,
  validAskRestResourceConsent,
  type AskRestResourceArgs,
  type AskRestResourceResult,
} from './ask-aera-source-native'
import { parseRestConfig, REST_CONNECTOR_KEY } from '@aera/connector-rest'
import { ASK_SOURCE_NATIVE_MAX_DAYS, ASK_SOURCE_NATIVE_PURPOSE } from '@aera/domain'
import type {
  AccessPolicyStore,
  DrizzleAskMoyskladNativeStore,
  DrizzleAskSourceNativeStore,
} from '@aera/db'
import { MemoryRateWindowStore } from '@aera/db'
import {
  validAskFieldConsentBody,
  validAskFieldInspectArgs,
  type AskFieldInspectArgs,
  type AskFieldReadReader,
} from './ask-aera-field-read'
import { recordValueEvent } from './value-events'
import { RateLimiter } from './rate-limit'
import { moyskladScopeQuestion, type AskMoyskladScopeReader } from './ask-aera-moysklad-scope'
import { bearer, HttpError, jsonObject, stringField, type Env } from './http'
import { requireProductAccess } from './product-access'
import {
  registerRevenueControlRoutes,
  resolveRevenueControlCheckout,
  type RevenueControlCheckoutSource,
} from './revenue-control'

/** Production server binding; explicit test/bootstrap dependency remains authoritative when supplied. */
let configuredAiSpend: AiSpendLedger | undefined
export function configureEffectiveEntitlementAiSpend(spend: AiSpendLedger | undefined): void {
  configuredAiSpend = spend
}

/** Ask spend for chat channels (Telegram, MAX) on the configured ledger; never fails an answer. */
export const recordChannelAskSpend = (workspaceId: string, at: Date) => (usage: LlmUsage) => {
  if (!configuredAiSpend) return
  void configuredAiSpend
    .record({
      id: `ask:${randomUUID()}`,
      workspaceId,
      kind: 'ask',
      subjectId: null,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      audioMs: null,
      at: at.toISOString(),
    })
    .catch((error: unknown) =>
      console.error(
        '[ai-spend] ask record failed:',
        error instanceof Error ? error.message : 'unknown',
      ),
    )
}

export type EffectiveEntitlementRouteDeps = {
  auth: AuthService
  store: TenantStore
  billing?: BillingReader
  /** Historical compatibility only; TrialGrant no longer participates in access decisions. */
  onboarding?: OnboardingReader
  aiRequests?: AiRequestMeter
  /** Volume of model work (tokens) per workspace; never prompts or answers. */
  aiSpend?: AiSpendLedger
  freeAccess?: FreeAccessLifecycle
  insightStates?: InsightStateStore
  forecastSnapshots?: ForecastSnapshotStore
  cloudRu?: CloudRuFoundationModelsConfig
  /** Persisted Ask AERA turns. The model only sees turns from the caller's current login session. */
  askHistory?: AskAeraHistoryStore
  /** Owner-only, grant-bound metadata; absent when archive is disabled. */
  moyskladScopeReader?: AskMoyskladScopeReader
  /** Owner-granted MoySklad archive: catalog, stock and per-item sales facts for the model. */
  askProductFacts?: AskProductFactsReader
  /** Aera's own CRM for Ask: totals counted in the database, matches searched there. */
  askCrm?: AskCrmReader
  /** Record scopes (permission sets, teams) that limit `askCrm` to what the asker may read. */
  askAccessPolicies?: AccessPolicyStore
  askOwnerName?: (userId: string) => Promise<string | null>
  /** First-party per-record field read with separate owner grant and audit. */
  askFieldReader?: AskFieldReadReader
  /** OFF unless owner-consented encrypted MoySklad archive is enabled. */
  askMoyskladNative?: Pick<DrizzleAskMoyskladNativeStore, 'inspect'>
  sourceNativeGrants?: DrizzleAskSourceNativeStore
  sourceNativeRead?: (input: {
    repo: Awaited<ReturnType<TenantStore['forWorkspace']>>
    actorId: string
    args: AskRestResourceArgs
  }) => Promise<AskRestResourceResult>
  /** Authoritative Revenue Control checkout projection or server-owned per-workspace resolver. */
  checkout?: RevenueControlCheckoutSource
  /** Legacy UI signal only. It must never be used as Revenue Control checkout authority. */
  paymentsEnabled?: boolean
  /**
   * Ask agent with read tools (ADR-025). Default: `AERA_ASK_AGENT=true` in the environment, i.e.
   * OFF. When off, or when the agent declines or fails, Ask answers exactly as before.
   */
  askAgent?: { enabled: boolean; model?: AskAgentModel | null }
  /** Pending actions Ask proposed (ADR-025 step 7); without it Ask proposes no writes. */
  askActions?: AskPendingActionStore
  /** Ask question counts shared by every API instance; memory when absent (tests). */
  askRateWindows?: RateWindowStore
  /** Bots this person can get the «AERA заметила» digest in; none without a linked bot. */
  noticedDigestChannels?: (
    userId: string,
    workspaceId: string,
  ) => Promise<AskNoticedDigestDto['channels']>
  now?: () => Date
}

type SubscriptionOverviewReader = BillingReader & {
  getSubscriptionOverview?: (
    workspaceId: string,
  ) => Promise<WorkspaceSubscriptionDto['subscription']>
}

function optionalStringList(
  body: Record<string, unknown>,
  key: string,
  maxItems: number,
  maxLength: number,
): string[] | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > maxItems)
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [key]: 'INVALID' })
  return value.map((item) => {
    if (typeof item !== 'string' || item.trim().length === 0 || item.length > maxLength)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [key]: 'INVALID' })
    return item.trim()
  })
}

/**
 * Blocks kept with a history turn. Only Core-built card data is stored; an action card keeps
 * just its id (its live state is read from the pending-action store, never from history).
 */
function historyBlocks(blocks: readonly AskBlockDto[]): AskBlockDto[] {
  return blocks.slice(0, 12)
}

/** Binds a confirmation to exactly these arguments: sha256 of the canonical JSON. */
function actionHash(tool: string, args: Record<string, unknown>): string {
  const canonical = (value: unknown): unknown =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value as Record<string, unknown>)
            .sort()
            .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
        )
      : value
  return createHash('sha256')
    .update(JSON.stringify({ tool, args: canonical(args) }))
    .digest('hex')
}

/** The card's view of a stored action; arguments and actor stay on the server. */
function pendingActionDto(record: AskPendingActionRecord): AskPendingActionDto {
  const preview = record.preview as AskActionProposal['preview'] & {
    editable?: AskActionProposal['editable']
  }
  return {
    id: record.id,
    tool: record.tool as AskPendingActionDto['tool'],
    risk: record.risk,
    status: record.status,
    argsHash: record.argsHash,
    preview: {
      title: preview.title,
      changes: preview.changes,
      target: preview.target,
      consequence: preview.consequence,
      ...(preview.message ? { message: preview.message } : {}),
    },
    editable: record.status === 'proposed' ? (preview.editable ?? []) : [],
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    result: record.result
      ? {
          href: (record.result['href'] as string | null) ?? null,
          ...(typeof record.result['sent'] === 'number' ? { sent: record.result['sent'] } : {}),
          ...(typeof record.result['failed'] === 'number'
            ? { failed: record.result['failed'] }
            : {}),
          ...(typeof record.result['notSent'] === 'number'
            ? { notSent: record.result['notSent'] }
            : {}),
        }
      : null,
    failure: record.failure,
  }
}

/** Turns shown in the cabinet history. */
const ASK_HISTORY_LIMIT = 50
/** Turns of the current login session sent to the model (3 question/answer pairs). */
const ASK_CONTEXT_TURNS = 6

/** Bind keys only. Client-supplied `current`/`comparison` amounts are discarded. */
function evidenceBindKeys(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 16)
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { evidence: 'INVALID' })
  const keys: string[] = []
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) keys.push(item.trim().slice(0, 64))
    else if (
      item &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      typeof (item as { metricKey?: unknown }).metricKey === 'string'
    )
      keys.push(
        String((item as { metricKey: string }).metricKey)
          .trim()
          .slice(0, 64),
      )
  }
  return keys.filter(Boolean)
}

/** «Спросить про это» (ADR-025 step 9): identifiers only; Core reads the entity itself. */
type AskAbout = {
  surface: 'widget' | 'record' | 'task'
  ref?: { object: 'deal' | 'contact' | 'company'; id: string }
  metricId?: string
  days?: number
}

const ASK_MODEL_VIEW_COLLECTION = 'ask_model_view'
const ASK_QUESTIONS_PER_MINUTE = 20

async function readAskModelView(
  repo: Pick<WorkspaceRepository, 'getWorkspaceDocument'>,
): Promise<AskModelView> {
  const stored = (await repo.getWorkspaceDocument(ASK_MODEL_VIEW_COLLECTION, 'workspace'))?.doc
  const flag = (key: keyof AskModelView) =>
    typeof stored?.[key] === 'boolean' ? (stored[key] as boolean) : ASK_MODEL_VIEW_DEFAULT[key]
  return { names: flag('names'), messages: flag('messages'), amounts: flag('amounts') }
}

/** Metrics the revenue investigation explains (paid revenue only; expected money is not paid). */
const ASK_INVESTIGATED_METRICS = new Set(['a.verified_paid_revenue', 'a.net_verified_revenue'])
const ASK_WHY = /почему|отчего|из-за\s+чего|в\s+ч[её]м\s+причин|why(?![a-z])|what\s+caused/iu

function parseAskAbout(body: Record<string, unknown>): AskAbout | null {
  const raw = body['about']
  if (raw === undefined) return null
  const fail = () => {
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { about: 'INVALID' })
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail()
  const about = raw as Record<string, unknown>
  if (Object.keys(about).some((key) => !['surface', 'ref', 'metricId', 'days'].includes(key)))
    fail()
  const surface = about['surface']
  if (surface !== 'widget' && surface !== 'record' && surface !== 'task') fail()
  const out: AskAbout = { surface: surface as AskAbout['surface'] }
  if (about['ref'] !== undefined) {
    const ref = about['ref'] as Record<string, unknown> | null
    if (
      !ref ||
      typeof ref !== 'object' ||
      !['deal', 'contact', 'company'].includes(String(ref['object'])) ||
      typeof ref['id'] !== 'string' ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(ref['id'])
    )
      fail()
    out.ref = { object: ref!['object'] as 'deal' | 'contact' | 'company', id: ref!['id'] as string }
  }
  if (about['metricId'] !== undefined) {
    if (
      typeof about['metricId'] !== 'string' ||
      !/^(?:a|crm)\.[A-Za-z0-9_]{1,80}$/.test(about['metricId'])
    )
      fail()
    out.metricId = about['metricId'] as string
  }
  if (about['days'] !== undefined) {
    const days = about['days']
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365) fail()
    out.days = days as number
  }
  if (!out.ref && !out.metricId) fail()
  return out
}

function parseAskAeraContext(body: Record<string, unknown>): AskAeraQuestionContext {
  const briefId = stringField(body, 'briefId', { max: 80, optional: true })?.trim()
  const insightId = stringField(body, 'insightId', { max: 80, optional: true })?.trim()
  const metricKeys = optionalStringList(body, 'metricKeys', 8, 64)
  const evidenceKeys = evidenceBindKeys(body['evidence'])
  return {
    ...(briefId ? { briefId } : {}),
    ...(insightId ? { insightId } : {}),
    ...(metricKeys && metricKeys.length > 0 ? { metricKeys } : {}),
    ...(evidenceKeys.length > 0 ? { evidenceKeys } : {}),
  }
}

/** Register the server-owned paid + no-card free access projection. */
export function registerEffectiveEntitlementRoutes(
  app: Hono<Env>,
  deps: EffectiveEntitlementRouteDeps,
): void {
  const now = deps.now ?? (() => new Date())
  const cloudRu = deps.cloudRu ?? cloudRuFoundationModelsConfigFromEnv(process.env)
  const askReadLimiter = new RateLimiter(now, 30, 60_000)
  /** Ask questions: 20 a minute per person, across workspaces and devices. */
  const askRateWindows = deps.askRateWindows ?? new MemoryRateWindowStore()
  const inFlightOpenRequests = new Map<string, number>()

  registerRevenueControlRoutes(app, {
    auth: deps.auth,
    store: deps.store,
    ...(deps.billing ? { billing: deps.billing } : {}),
    ...(deps.aiRequests ? { aiRequests: deps.aiRequests } : {}),
    ...(deps.freeAccess ? { freeAccess: deps.freeAccess } : {}),
    ...(deps.insightStates ? { insightStates: deps.insightStates } : {}),
    ...(deps.forecastSnapshots ? { forecastSnapshots: deps.forecastSnapshots } : {}),
    checkout: deps.checkout ?? null,
    now,
  })
  registerPaymentCheckRoutes(app, { auth: deps.auth, store: deps.store, now })

  /** A ledger failure is logged and never fails the customer's answer. */
  const recordAskSpend = (workspaceId: string, at: Date) => (usage: LlmUsage) => {
    const spend = deps.aiSpend ?? configuredAiSpend
    if (!spend) return
    void spend
      .record({
        id: `ask:${randomUUID()}`,
        workspaceId,
        kind: 'ask',
        subjectId: null,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        audioMs: null,
        at: at.toISOString(),
      })
      .catch((error: unknown) =>
        console.error(
          '[ai-spend] ask record failed:',
          error instanceof Error ? error.message : 'unknown',
        ),
      )
  }

  const requireWorkspaceRead = async (c: Context<Env>) => {
    const { userId, sessionId } = await deps.auth.resolveAccess(
      bearer(c.req.header('authorization')),
    )
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (candidate) => candidate.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, 'workspace.read'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { repo, workspace, userId, sessionId, actorRole: membership.role }
  }

  app.get('/workspaces/:workspaceId/entitlements', async (c) => {
    const { workspace } = await requireWorkspaceRead(c)
    const workspaceId = workspace.id
    if (!deps.billing)
      throw new HttpError(503, 'ENTITLEMENTS_UNAVAILABLE', 'errors.entitlementsUnavailable')
    const subscription = await deps.billing.getSubscriptionAccess(workspaceId)
    const at = now()
    const effectiveAccess = resolveEffectiveAccess({
      ...(subscription ? { subscription } : {}),
      now: at,
    })
    const onboarding = deps.onboarding
      ? await deps.onboarding.getWorkspaceOnboarding(workspaceId)
      : undefined
    const usage = deps.aiRequests ? await deps.aiRequests.getUsage(workspaceId, at) : null
    const persisted = deps.freeAccess
      ? await deps.freeAccess.project({
          workspaceId,
          paid: effectiveAccess.source === 'PAID_SUBSCRIPTION',
          limit: usage?.limit ?? 15,
          used: usage?.used ?? 0,
          at,
        })
      : null
    const trialSource = {
      startedAt: subscription?.trialStartedAt,
      endsAt: subscription?.trialEndsAt,
    }
    const trialClock = isRegistrationTrialClock(trialSource)
      ? projectRegistrationTrial(trialSource, at)
      : undefined
    const frozen = isWorkspaceFrozen({
      access: effectiveAccess,
      onboardingStage: onboarding?.stage ?? null,
      trialGranted: effectiveAccess.source === 'TRIAL_GRANT',
    })
    return c.json<WorkspaceEntitlementsDto>({
      workspaceId,
      effectiveAccess,
      frozen,
      productAccess: resolveProductAccess({
        ...(workspace.status ? { workspaceStatus: workspace.status } : {}),
        onboardingStage: onboarding?.stage ?? null,
        access: effectiveAccess,
        ...(persisted ? { freeAccessStatus: persisted.status } : {}),
      }),
      ...(trialClock ? { trial: trialClock } : {}),
      ...(frozen && subscription?.freePlanStep ? { freePlanStep: subscription.freePlanStep } : {}),
    })
  })

  app.get('/workspaces/:workspaceId/billing/subscription', async (c) => {
    const { workspace } = await requireWorkspaceRead(c)
    const billing = deps.billing as SubscriptionOverviewReader | undefined
    if (!billing?.getSubscriptionOverview)
      throw new HttpError(503, 'BILLING_SUBSCRIPTION_UNAVAILABLE', 'errors.billing.unavailable')
    return c.json<WorkspaceSubscriptionDto>({
      workspaceId: workspace.id,
      subscription: await billing.getSubscriptionOverview(workspace.id),
      limits: workspace.entitlements,
      aiRequests: deps.aiRequests ? await deps.aiRequests.getUsage(workspace.id, now()) : null,
      checkout: resolveRevenueControlCheckout(deps.checkout, workspace),
      paymentsEnabled: deps.paymentsEnabled === true,
    })
  })

  // ADR-024. The registry contains no raw-archive or provider-write operations.
  // Per-token connection/provider capability is explicitly NOT verified.
  app.get('/workspaces/:workspaceId/ask-aera/capabilities', async (c) => {
    const { repo, actorRole } = await requireWorkspaceRead(c)
    await requireProductAccess(repo.workspaceId, 'read', {
      ...(deps.billing ? { billing: deps.billing } : {}),
      now,
    })
    c.header('Cache-Control', 'no-store, private')
    return c.json({
      workspaceId: repo.workspaceId,
      version: 1,
      tools: permittedAskReadTools(actorRole),
      // Own-CRM changes Ask may propose; each runs only after the person confirms it.
      actions: workspaceRoleHasPermission(actorRole, 'records.write')
        ? ASK_CRM_ACTIONS.map((type) => ({ type, object: 'deal', confirmation: 'required' }))
        : [],
      proposalMinutes: ASK_CRM_PROPOSAL_TTL_MS / 60_000,
    })
  })

  // «Что видит ИИ»: any member can read what the model sees; owner and admin change it.
  const modelViewDto = (view: AskModelView, role: WorkspaceRole): AskModelViewDto => ({
    ...view,
    canManage: workspaceRoleHasPermission(role, 'workspace.update'),
  })
  app.get('/workspaces/:workspaceId/ask-aera/model-view', async (c) => {
    const { repo, actorRole } = await requireWorkspaceRead(c)
    c.header('Cache-Control', 'no-store, private')
    return c.json(modelViewDto(await readAskModelView(repo), actorRole))
  })

  app.put('/workspaces/:workspaceId/ask-aera/model-view', async (c) => {
    const { repo, userId, actorRole } = await requireWorkspaceRead(c)
    if (!workspaceRoleHasPermission(actorRole, 'workspace.update'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
        requires: 'workspace.update',
      })
    const body = await jsonObject(c)
    const current = await readAskModelView(repo)
    const next = { ...current }
    for (const key of ['names', 'messages', 'amounts'] as const) {
      if (body[key] === undefined) continue
      if (typeof body[key] !== 'boolean')
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [key]: 'INVALID' })
      next[key] = body[key]
    }
    const at = now().toISOString()
    const stored = await repo.getWorkspaceDocument(ASK_MODEL_VIEW_COLLECTION, 'workspace')
    await repo.putWorkspaceDocument({
      workspaceId: repo.workspaceId,
      collection: ASK_MODEL_VIEW_COLLECTION,
      id: 'workspace',
      doc: { ...next, updatedBy: userId },
      createdAt: stored?.createdAt ?? at,
      updatedAt: at,
    })
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId: userId,
      action: 'ask_model_view_updated',
      targetType: 'workspace',
      targetId: repo.workspaceId,
      at,
      details: {
        names: String(next.names),
        messages: String(next.messages),
        amounts: String(next.amounts),
      },
    })
    return c.json(modelViewDto(next, actorRole))
  })

  // «AERA заметила» (ADR-025 step 10): deterministic findings for Home, read through the
  // cabinet routes as this person. Off with the Ask agent flag; nothing is charged.
  app.get('/workspaces/:workspaceId/ask-aera/noticed', async (c) => {
    const { repo, workspace, userId, actorRole } = await requireWorkspaceRead(c)
    await requireProductAccess(repo.workspaceId, 'read', {
      ...(deps.billing ? { billing: deps.billing } : {}),
      now,
    })
    c.header('Cache-Control', 'no-store, private')
    const at = now()
    const enabled = deps.askAgent?.enabled ?? process.env['AERA_ASK_AGENT'] === 'true'
    const authorization = c.req.header('authorization')
    if (!enabled || !authorization)
      return c.json<AskNoticedDto>({
        workspaceId: workspace.id,
        enabled: false,
        computedAt: at.toISOString(),
        items: [],
      })
    const locale: AskAeraLocale = c.req.query('locale') === 'en' ? 'en' : 'ru'
    const inputs = await noticedInputsFromExecutor(
      createLoopbackExecutor({
        app,
        authorization,
        workspaceId: workspace.id,
        actorId: userId,
        role: actorRole,
        locale,
        at,
      }),
    )
    const day = new Intl.DateTimeFormat('en-CA', {
      timeZone: workspace.timezone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(at)
    return c.json<AskNoticedDto>({
      workspaceId: workspace.id,
      enabled: true,
      computedAt: at.toISOString(),
      items: detectNoticed(inputs, { locale, day }),
    })
  })

  /** The digest setting: per person, off until they turn it on. */
  app.get('/workspaces/:workspaceId/ask-aera/noticed/digest', async (c) => {
    const { repo, userId, actorRole } = await requireWorkspaceRead(c)
    c.header('Cache-Control', 'no-store, private')
    const channels = (await deps.noticedDigestChannels?.(userId, repo.workspaceId)) ?? []
    return c.json<AskNoticedDigestDto>(
      noticedDigestDto(actorRole, await readNoticedDigest(repo, userId), channels),
    )
  })

  app.put('/workspaces/:workspaceId/ask-aera/noticed/digest', async (c) => {
    const { repo, userId, actorRole } = await requireWorkspaceRead(c)
    const body = await jsonObject(c)
    if (typeof body['enabled'] !== 'boolean')
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { enabled: 'INVALID' })
    const channels = (await deps.noticedDigestChannels?.(userId, repo.workspaceId)) ?? []
    // Turning it off is always allowed; on needs a role that sees the whole workspace and a bot.
    if (body['enabled'] && !(noticedDigestAvailable(actorRole) && channels.length > 0))
      throw new HttpError(409, 'DIGEST_UNAVAILABLE', 'errors.forbidden')
    await writeNoticedDigest(repo, { userId, enabled: body['enabled'], at: now() })
    return c.json<AskNoticedDigestDto>(
      noticedDigestDto(actorRole, { enabled: body['enabled'] }, channels),
    )
  })

  // Consent creation is a separate authenticated OWNER action, never a chat
  // utterance. It does not grant provider reads, external writes or model use.
  app.post('/workspaces/:workspaceId/ask-aera/field-consents', async (c) => {
    const { repo, userId, sessionId, actorRole } = await requireWorkspaceRead(c)
    if (actorRole !== 'owner' || !workspaceRoleHasPermission(actorRole, 'integrations.manage'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    if (!deps.askFieldReader)
      throw new HttpError(503, 'ASK_FIELD_READER_UNAVAILABLE', 'errors.unavailable')
    await requireProductAccess(repo.workspaceId, 'write', {
      ...(deps.billing ? { billing: deps.billing } : {}),
      now,
    })
    if (!askReadLimiter.allow(repo.workspaceId + ':' + userId))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    if (!validAskFieldConsentBody(body))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        fields: 'INVALID_OR_CONFIRMATION_MISSING',
      })
    const at = now()
    if (
      Date.parse(body.expiresAt) <= at.getTime() ||
      Date.parse(body.expiresAt) - at.getTime() > 30 * 86_400_000
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        expiresAt: 'INVALID',
      })
    // Reject before any mutation if this user's session has changed.
    const before = await requireWorkspaceRead(c)
    if (
      before.userId !== userId ||
      before.sessionId !== sessionId ||
      before.actorRole !== actorRole
    )
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const grant = await deps.askFieldReader.grant({
      workspaceId: repo.workspaceId,
      connectionId: body.connectionId,
      canonicalType: body.canonicalType,
      fields: body.fields,
      approvedBy: userId,
      approvedAt: at.toISOString(),
      expiresAt: body.expiresAt,
    })
    try {
      const after = await requireWorkspaceRead(c)
      if (after.userId !== userId || after.sessionId !== sessionId || after.actorRole !== actorRole)
        throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      await requireProductAccess(repo.workspaceId, 'write', {
        ...(deps.billing ? { billing: deps.billing } : {}),
        now,
      })
    } catch (error) {
      // Never leave an unacknowledged owner grant active after
      // mid-request session revocation or entitlement loss. The revision CAS must
      // not invalidate a newer grant from another valid owner.
      await deps.askFieldReader.invalidateRevision({
        workspaceId: repo.workspaceId,
        connectionId: body.connectionId,
        canonicalType: body.canonicalType,
        revision: grant.revision,
        at: now().toISOString(),
      })
      throw error
    }
    c.header('Cache-Control', 'no-store, private')
    return c.json({
      workspaceId: grant.workspaceId,
      connectionId: grant.connectionId,
      canonicalType: grant.canonicalType,
      fields: grant.fields,
      approvedAt: grant.approvedAt,
      expiresAt: grant.expiresAt,
      purpose: 'first_party_answer',
      modelDisclosureAllowed: false,
      providerTokenPermissionsVerified: false,
    })
  })

  app.get(
    '/workspaces/:workspaceId/ask-aera/field-consents/:connectionId/:canonicalType',
    async (c) => {
      const { repo, actorRole, userId, sessionId } = await requireWorkspaceRead(c)
      if (actorRole !== 'owner') throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      if (!deps.askFieldReader)
        throw new HttpError(503, 'ASK_FIELD_READER_UNAVAILABLE', 'errors.unavailable')
      const scope = {
        connectionId: c.req.param('connectionId'),
        canonicalType: c.req.param('canonicalType'),
        recordId: 'fixture',
        fields: ['displayLabel'],
      }
      if (!validAskFieldInspectArgs(scope))
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
          canonicalType: 'INVALID',
        })
      const { connectionId, canonicalType } = scope
      await requireProductAccess(repo.workspaceId, 'read', {
        ...(deps.billing ? { billing: deps.billing } : {}),
        now,
      })
      const grant = await deps.askFieldReader.grantSummary({
        workspaceId: repo.workspaceId,
        connectionId,
        canonicalType,
        at: now().toISOString(),
      })
      const fresh = await requireWorkspaceRead(c)
      if (fresh.userId !== userId || fresh.sessionId !== sessionId || fresh.actorRole !== actorRole)
        throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      c.header('Cache-Control', 'no-store, private')
      return c.json({
        state: grant ? 'consented' : 'not_consented',
        grant: grant
          ? {
              connectionId: grant.connectionId,
              canonicalType: grant.canonicalType,
              fields: grant.fields,
              approvedAt: grant.approvedAt,
              expiresAt: grant.expiresAt,
              purpose: 'first_party_answer',
            }
          : null,
        modelDisclosureAllowed: false,
      })
    },
  )

  app.delete(
    '/workspaces/:workspaceId/ask-aera/field-consents/:connectionId/:canonicalType',
    async (c) => {
      const { repo, userId, sessionId, actorRole } = await requireWorkspaceRead(c)
      if (actorRole !== 'owner' || !deps.askFieldReader)
        throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      await requireProductAccess(repo.workspaceId, 'write', {
        ...(deps.billing ? { billing: deps.billing } : {}),
        now,
      })
      const scope = {
        connectionId: c.req.param('connectionId'),
        canonicalType: c.req.param('canonicalType'),
        recordId: 'fixture',
        fields: ['displayLabel'],
      }
      if (!validAskFieldInspectArgs(scope))
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
          canonicalType: 'INVALID',
        })
      const { connectionId, canonicalType } = scope
      const fresh = await requireWorkspaceRead(c)
      if (fresh.userId !== userId || fresh.sessionId !== sessionId || fresh.actorRole !== actorRole)
        throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      const at = now()
      await deps.askFieldReader.revoke({
        workspaceId: repo.workspaceId,
        connectionId,
        canonicalType,
        at: at.toISOString(),
        revokedBy: userId,
      })
      c.header('Cache-Control', 'no-store, private')
      return c.json({ state: 'revoked', modelDisclosureAllowed: false })
    },
  )

  /**
   * All REST-based integrations use one owner-authenticated first-party
   * resource grant. This does NOT follow arbitrary URLs, issue provider writes,
   * expand unapproved fields or share provider text with an LLM.
   */
  app.post('/workspaces/:workspaceId/ask-aera/source-native-consents', async (c) => {
    const { repo, userId, sessionId, actorRole } = await requireWorkspaceRead(c)
    if (actorRole !== 'owner' || !workspaceRoleHasPermission(actorRole, 'integrations.manage'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    if (!deps.sourceNativeGrants || !deps.sourceNativeRead)
      throw new HttpError(503, 'ASK_SOURCE_NATIVE_DISABLED', 'errors.unavailable')
    await requireProductAccess(repo.workspaceId, 'write', {
      ...(deps.billing ? { billing: deps.billing } : {}),
      now,
    })
    if (!askReadLimiter.allow(repo.workspaceId + ':' + userId))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    if (!validAskRestResourceConsent(body))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        consent: 'CONFIRMATION_AND_FIELDS_REQUIRED',
      })
    const at = now()
    if (
      Date.parse(body.expiresAt) <= at.getTime() ||
      Date.parse(body.expiresAt) - at.getTime() > ASK_SOURCE_NATIVE_MAX_DAYS * 86_400_000
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        expiresAt: 'INVALID',
      })
    const connection = await repo.getConnection(body.connectionId)
    if (
      !connection ||
      connection.workspaceId !== repo.workspaceId ||
      connection.providerKey !== REST_CONNECTOR_KEY ||
      connection.health.status === 'disconnected'
    )
      throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
    const parsed = parseRestConfig(connection.config ?? {})
    const resource = parsed.ok
      ? parsed.value.resources.find((value) => value.key === body.resourceKey)
      : undefined
    if (
      !resource ||
      !safeAskRestResource(resource) ||
      (parsed.ok && ['token_exchange', 'body_template'].includes(parsed.value.auth.kind))
    )
      throw new HttpError(422, 'ASK_RESOURCE_MODE_UNSUPPORTED', 'errors.validation')
    const before = await requireWorkspaceRead(c)
    if (
      before.userId !== userId ||
      before.sessionId !== sessionId ||
      before.actorRole !== actorRole
    )
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const scope = {
      workspaceId: repo.workspaceId,
      connectionId: body.connectionId,
      resourceKey: body.resourceKey,
    }
    let grant: Awaited<ReturnType<DrizzleAskSourceNativeStore['grant']>>
    try {
      grant = await deps.sourceNativeGrants.grant({
        ...scope,
        fields: body.fields,
        approvedBy: userId,
        approvedAt: at.toISOString(),
        expiresAt: body.expiresAt,
      })
    } catch (error) {
      if (
        error instanceof Error &&
        ['ASK_SOURCE_NATIVE_OWNER_DENIED', 'ASK_SOURCE_NATIVE_WORKSPACE_INACTIVE'].includes(
          error.message,
        )
      )
        throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      if (error instanceof Error && error.message === 'ASK_SOURCE_NATIVE_RESOURCE_UNAVAILABLE')
        throw new HttpError(422, 'ASK_RESOURCE_MODE_UNSUPPORTED', 'errors.validation')
      throw error
    }
    try {
      const after = await requireWorkspaceRead(c)
      if (after.userId !== userId || after.sessionId !== sessionId || after.actorRole !== actorRole)
        throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      await requireProductAccess(repo.workspaceId, 'write', {
        ...(deps.billing ? { billing: deps.billing } : {}),
        now,
      })
    } catch (error) {
      await deps.sourceNativeGrants.invalidateRevision({
        ...scope,
        revision: grant.revision,
        at: now().toISOString(),
      })
      throw error
    }
    c.header('Cache-Control', 'no-store, private')
    return c.json({
      state: 'consented' as const,
      ...scope,
      fields: [...grant.fields],
      expiresAt: grant.expiresAt,
      purpose: ASK_SOURCE_NATIVE_PURPOSE,
      modelDisclosureAllowed: false as const,
      providerScopesVerified: false as const,
    })
  })

  app.get(
    '/workspaces/:workspaceId/ask-aera/source-native-consents/:connectionId/:resourceKey',
    async (c) => {
      const { repo, userId, sessionId, actorRole } = await requireWorkspaceRead(c)
      if (actorRole !== 'owner') throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      if (!deps.sourceNativeGrants)
        throw new HttpError(503, 'ASK_SOURCE_NATIVE_DISABLED', 'errors.unavailable')
      const scope = {
        workspaceId: repo.workspaceId,
        connectionId: c.req.param('connectionId'),
        resourceKey: c.req.param('resourceKey'),
      }
      if (
        !validAskRestResourceArgs({
          connectionId: scope.connectionId,
          resourceKey: scope.resourceKey,
          fields: ['id'],
        })
      )
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
      await requireProductAccess(repo.workspaceId, 'read', {
        ...(deps.billing ? { billing: deps.billing } : {}),
        now,
      })
      const grant = await deps.sourceNativeGrants.grantSummary({
        ...scope,
        at: now().toISOString(),
      })
      const after = await requireWorkspaceRead(c)
      if (after.userId !== userId || after.sessionId !== sessionId || after.actorRole !== actorRole)
        throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      c.header('Cache-Control', 'no-store, private')
      return c.json({
        state: grant ? 'consented' : 'not_consented',
        grant: grant
          ? {
              connectionId: scope.connectionId,
              resourceKey: scope.resourceKey,
              fields: [...grant.fields],
              expiresAt: grant.expiresAt,
              purpose: ASK_SOURCE_NATIVE_PURPOSE,
            }
          : null,
        modelDisclosureAllowed: false,
      })
    },
  )

  app.delete(
    '/workspaces/:workspaceId/ask-aera/source-native-consents/:connectionId/:resourceKey',
    async (c) => {
      const { repo, userId, sessionId, actorRole } = await requireWorkspaceRead(c)
      if (actorRole !== 'owner') throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      if (!deps.sourceNativeGrants)
        throw new HttpError(503, 'ASK_SOURCE_NATIVE_DISABLED', 'errors.unavailable')
      const scope = {
        workspaceId: repo.workspaceId,
        connectionId: c.req.param('connectionId'),
        resourceKey: c.req.param('resourceKey'),
      }
      if (
        !validAskRestResourceArgs({
          connectionId: scope.connectionId,
          resourceKey: scope.resourceKey,
          fields: ['id'],
        })
      )
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
      await requireProductAccess(repo.workspaceId, 'write', {
        ...(deps.billing ? { billing: deps.billing } : {}),
        now,
      })
      const before = await requireWorkspaceRead(c)
      if (
        before.userId !== userId ||
        before.sessionId !== sessionId ||
        before.actorRole !== actorRole
      )
        throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      await deps.sourceNativeGrants.revoke({
        ...scope,
        revokedBy: userId,
        at: now().toISOString(),
      })
      c.header('Cache-Control', 'no-store, private')
      return c.json({ state: 'revoked', modelDisclosureAllowed: false })
    },
  )

  app.post('/workspaces/:workspaceId/ask-aera/tools', async (c) => {
    const { repo, actorRole, userId, sessionId } = await requireWorkspaceRead(c)
    await requireProductAccess(repo.workspaceId, 'read', {
      ...(deps.billing ? { billing: deps.billing } : {}),
      now,
    })
    if (!askReadLimiter.allow(repo.workspaceId + ':' + userId))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    if (typeof body['tool'] !== 'string' || !isAskReadTool(body['tool']))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { tool: 'INVALID' })
    const tool = body['tool']
    const query = Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'tool'))
    // Arguments exist only for this fixed, canonical aggregate. Arbitrary URLs,
    // fields, SQL, provider paths and unrecognized tool parameters fail closed.
    const args: AskRecordAggregateArgs | undefined =
      tool === 'records.aggregate' && validAskRecordAggregateArgs(query) ? query : undefined
    const sourceAfter =
      tool === 'sources.capabilities' &&
      Object.keys(query).length === 1 &&
      typeof query['after'] === 'string' &&
      /^[A-Za-z0-9_-]{1,128}$/.test(query['after'])
        ? query['after']
        : undefined
    const timelineArgs: AskTimelineArgs | undefined =
      tool === 'records.timeline' && validAskTimelineArgs(query) ? query : undefined
    const fieldArgs: AskFieldInspectArgs | undefined =
      tool === 'records.inspect' && validAskFieldInspectArgs(query) ? query : undefined
    const nativeMoyskladArgs: AskMoyskladNativeToolArgs | undefined =
      tool === 'moysklad.native_inspect' && validMoyskladNativeToolArgs(query) ? query : undefined
    const liveRestArgs: AskRestResourceArgs | undefined =
      tool === 'sources.resource_page' && validAskRestResourceArgs(query) ? query : undefined
    if (
      Object.keys(body).length > 9 ||
      (tool === 'records.aggregate'
        ? !args
        : tool === 'records.timeline'
          ? !timelineArgs
          : tool === 'records.inspect'
            ? !fieldArgs
            : tool === 'moysklad.native_inspect'
              ? !nativeMoyskladArgs
              : tool === 'sources.resource_page'
                ? !liveRestArgs
                : tool === 'sources.capabilities'
                  ? Object.keys(query).length > 0 && !sourceAfter
                  : Object.keys(query).length !== 0)
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { tool: 'INVALID' })
    if (!canRunAskReadTool(actorRole, tool))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const at = now()
    if (
      tool === 'records.timeline' &&
      timelineArgs?.snapshotAt &&
      (Date.parse(timelineArgs.snapshotAt) > at.getTime() ||
        at.getTime() - Date.parse(timelineArgs.snapshotAt) > 60 * 60_000)
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        snapshotAt: 'EXPIRED_OR_FUTURE',
      })
    let result: Awaited<ReturnType<typeof runAskReadTool>>
    try {
      result = await runAskReadTool({
        repo,
        role: actorRole,
        tool,
        actorId: userId,
        at,
        ...(args ? { args } : {}),
        ...(timelineArgs ? { timelineArgs } : {}),
        ...(fieldArgs ? { fieldArgs } : {}),
        ...(deps.askFieldReader ? { fieldReader: deps.askFieldReader } : {}),
        ...(nativeMoyskladArgs ? { nativeMoyskladArgs } : {}),
        ...(deps.askMoyskladNative ? { nativeMoyskladReader: deps.askMoyskladNative } : {}),
        ...(liveRestArgs ? { liveRestArgs } : {}),
        ...(deps.sourceNativeRead ? { liveRestReader: deps.sourceNativeRead } : {}),
        ...(sourceAfter ? { sourceAfter } : {}),
        ...(deps.moyskladScopeReader ? { scopeReader: deps.moyskladScopeReader } : {}),
      })
    } catch (error) {
      // A cursor outside the entitlement-bounded period is client validation,
      // not an internal error or a signal that provider records were empty.
      if (
        tool === 'records.timeline' &&
        error instanceof Error &&
        (error.message === 'Invalid canonical timeline cursor' ||
          error.message === 'ASK_TIMELINE_SNAPSHOT_EXPIRED')
      )
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
          cursor: 'INVALID_OR_EXPIRED',
        })
      throw error
    }
    // Resolve session and membership once again after potentially slow analysis.
    // A revoked user, downgraded member or rotated login must get no result.
    const fresh = await requireWorkspaceRead(c)
    if (
      fresh.userId !== userId ||
      fresh.sessionId !== sessionId ||
      fresh.actorRole !== actorRole ||
      !canRunAskReadTool(fresh.actorRole, tool)
    )
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    await requireProductAccess(repo.workspaceId, 'read', {
      ...(deps.billing ? { billing: deps.billing } : {}),
      now,
    })
    await recordValueEvent(repo, {
      actorId: userId,
      kind: 'ASK_AERA',
      targetType: 'ask_aera_tool',
      targetId: tool,
      at,
      details: { tool, resultState: result.state },
    })
    c.header('Cache-Control', 'no-store, private')
    return c.json(result)
  })

  app.get('/workspaces/:workspaceId/ask-aera/history', async (c) => {
    const { workspace, userId, sessionId } = await requireWorkspaceRead(c)
    const messages = deps.askHistory
      ? await deps.askHistory.listRecent(workspace.id, userId, ASK_HISTORY_LIMIT)
      : []
    // An action card shows its live state (confirmed, expired…), never the state it was saved in.
    const live = async (blocks: readonly AskBlockDto[]): Promise<AskBlockDto[]> => {
      const out: AskBlockDto[] = []
      for (const block of blocks) {
        if (block.type !== 'action') {
          out.push(block)
          continue
        }
        const record = deps.askActions
          ? await deps.askActions.get(workspace.id, block.pendingAction.id)
          : null
        if (!record || record.actorId !== userId) continue
        const expired = record.status === 'proposed' && record.expiresAt <= now().toISOString()
        out.push({
          type: 'action',
          pendingAction: pendingActionDto(expired ? { ...record, status: 'expired' } : record),
        })
      }
      return out
    }
    const withBlocks = await Promise.all(
      messages.map(async (message) =>
        message.blocks?.length ? live(message.blocks as AskBlockDto[]) : [],
      ),
    )
    return c.json<AskAeraHistoryDto>({
      workspaceId: workspace.id,
      messages: messages.map((message, index) => ({
        id: message.id,
        role: message.role,
        text: message.text,
        kind: message.kind,
        ...(withBlocks[index]?.length ? { blocks: withBlocks[index] } : {}),
        createdAt: message.createdAt,
        currentSession: message.sessionId === sessionId,
      })),
    })
  })

  // ── Ask pending actions (ADR-025 step 7, ADR-023): confirm / revise / reject ─────────────────
  const actionAccess = async (c: Context<Env>) => {
    c.header('Cache-Control', 'no-store, private')
    const access = await requireWorkspaceRead(c)
    await requireProductAccess(access.workspace.id, 'write', {
      ...(deps.billing ? { billing: deps.billing } : {}),
      now,
    })
    if (!deps.askActions) throw new HttpError(404, 'ACTION_NOT_FOUND', 'errors.notFound')
    const record = await deps.askActions.get(access.workspace.id, c.req.param('actionId') ?? '')
    // Another person's proposal does not exist for this caller.
    if (!record || record.actorId !== access.userId)
      throw new HttpError(404, 'ACTION_NOT_FOUND', 'errors.notFound')
    const at = now()
    if (record.status === 'proposed' && record.expiresAt <= at.toISOString()) {
      const expired = await deps.askActions.close({
        workspaceId: record.workspaceId,
        id: record.id,
        actorId: access.userId,
        status: 'expired',
        now: at.toISOString(),
      })
      return { ...access, record: expired ?? { ...record, status: 'expired' as const }, at }
    }
    return { ...access, record, at }
  }
  const actionAudit = (
    repo: Awaited<ReturnType<typeof requireWorkspaceRead>>['repo'],
    record: AskPendingActionRecord,
    action: 'ask_aera_action_confirmed' | 'ask_aera_action_rejected' | 'ask_aera_action_failed',
    actorId: string,
    at: Date,
    extra: Record<string, string> = {},
  ) =>
    repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId,
      action,
      targetType: 'ask_pending_action',
      targetId: record.id,
      at: at.toISOString(),
      details: {
        origin: 'ask_aera',
        tool: record.tool,
        risk: record.risk,
        proposalId: record.id,
        ...extra,
      },
    })
  const notPending = (record: AskPendingActionRecord) =>
    record.status === 'expired'
      ? new HttpError(410, 'ACTION_EXPIRED', 'errors.validation')
      : new HttpError(409, 'ACTION_NOT_PENDING', 'errors.validation', { status: record.status })

  /**
   * A T2 send: role and every recipient's record scope are re-checked, then one atomic claim,
   * then one request per recipient. An unknown outcome is recorded and never retried.
   */
  const confirmSend = async (
    c: Context<Env>,
    input: {
      record: AskPendingActionRecord
      userId: string
      sessionId: string
      actorRole: WorkspaceRole
      repo: Awaited<ReturnType<typeof requireWorkspaceRead>>['repo']
      workspaceId: string
      at: Date
      argsHash: string
    },
  ) => {
    const { record, userId, actorRole, repo, workspaceId, at } = input
    const tool = record.tool as AskSendTool
    if (
      !ASK_SEND_TOOLS[tool].requires.every((permission) =>
        workspaceRoleHasPermission(actorRole, permission),
      )
    )
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const scoped = (ids: string[], objectType: 'contact' | 'company') =>
      scopedRecipientContacts({
        policies: deps.askAccessPolicies,
        crm: deps.askCrm as Parameters<typeof scopedRecipientContacts>[0]['crm'],
        workspaceId,
        actorId: userId,
        role: actorRole,
        contactIds: ids,
        objectType,
      })
    // Every recipient's client: chats carry contactIds, reminders carry contact/company links.
    const recipients: Array<{ contactId: string | null; companyId: string | null }> =
      tool === 'reminders.send'
        ? ((record.args['recipients'] as Array<{
            contactId: string | null
            companyId: string | null
          }>) ?? [])
        : ((record.args['contactIds'] as Array<string | null> | undefined) ?? []).map(
            (contactId) => ({ contactId, companyId: null }),
          )
    const contacts = await scoped(
      recipients.flatMap((item) => (item.contactId ? [item.contactId] : [])),
      'contact',
    )
    const companies = await scoped(
      recipients.flatMap((item) => (!item.contactId && item.companyId ? [item.companyId] : [])),
      'company',
    )
    const outside = recipients.some((item) =>
      item.contactId
        ? !contacts.allowed.has(item.contactId)
        : item.companyId
          ? !companies.allowed.has(item.companyId)
          : contacts.scope !== 'all',
    )
    // A recipient left the person's scope since the card was shown: nothing is sent.
    if (outside) throw new HttpError(403, 'RECIPIENT_OUT_OF_SCOPE', 'errors.forbidden')
    const claimed = await deps.askActions!.claim({
      workspaceId,
      id: record.id,
      actorId: userId,
      sessionId: input.sessionId,
      argsHash: input.argsHash,
      now: at.toISOString(),
    })
    if (!claimed) {
      const fresh = await deps.askActions!.get(workspaceId, record.id)
      throw fresh && fresh.status !== 'proposed'
        ? notPending(fresh)
        : new HttpError(409, 'ACTION_MISMATCH', 'errors.validation')
    }
    const outcome = await executeAskSend({
      app,
      authorization: c.req.header('authorization') ?? '',
      workspaceId,
      actorId: userId,
      proposalId: record.id,
      tool,
      args: claimed.args,
    })
    const result = {
      href: outcome.href,
      sent: outcome.sent,
      failed: outcome.failed,
      notSent: outcome.notSent,
    }
    const failure =
      outcome.state === 'done'
        ? null
        : {
            partial: 'PARTIAL',
            failed: 'SEND_FAILED',
            denied: 'PERMISSION_DENIED',
            unknown: 'UNKNOWN_OUTCOME',
          }[outcome.state]
    await deps.askActions!.finish(workspaceId, record.id, {
      status:
        outcome.state === 'done' ? 'confirmed' : outcome.state === 'unknown' ? 'unknown' : 'failed',
      result,
      ...(failure ? { failure } : {}),
    })
    await actionAudit(
      repo,
      record,
      outcome.state === 'done' ? 'ask_aera_action_confirmed' : 'ask_aera_action_failed',
      userId,
      at,
      {
        sent: String(outcome.sent),
        failed: String(outcome.failed),
        notSent: String(outcome.notSent),
        ...(failure ? { failure } : {}),
      },
    )
    const saved = (await deps.askActions!.get(workspaceId, record.id))!
    return c.json(
      { action: pendingActionDto(saved) },
      outcome.state === 'done'
        ? 200
        : outcome.state === 'denied'
          ? 403
          : outcome.state === 'unknown'
            ? 502
            : 422,
    )
  }

  app.get('/workspaces/:workspaceId/ask-aera/actions/:actionId', async (c) => {
    const { record } = await actionAccess(c)
    return c.json({ action: pendingActionDto(record) })
  })

  app.post('/workspaces/:workspaceId/ask-aera/actions/:actionId/confirm', async (c) => {
    const { record, userId, sessionId, actorRole, repo, workspace, at } = await actionAccess(c)
    const body = await jsonObject(c)
    const argsHash = stringField(body, 'argsHash', { max: 128 })!
    if (record.status !== 'proposed') throw notPending(record)
    if (record.tool in ASK_SEND_TOOLS)
      return confirmSend(c, {
        record,
        userId,
        sessionId,
        actorRole,
        repo,
        workspaceId: workspace.id,
        at,
        argsHash,
      })
    const tool = record.tool as AskWriteTool
    if (!(tool in ASK_WRITE_TOOLS))
      throw new HttpError(409, 'ACTION_NOT_PENDING', 'errors.validation')
    // A role that lost the right since the proposal fails before anything is claimed.
    if (
      !ASK_WRITE_TOOLS[tool].requires.every((permission) =>
        workspaceRoleHasPermission(actorRole, permission),
      )
    )
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const claimed = await deps.askActions!.claim({
      workspaceId: workspace.id,
      id: record.id,
      actorId: userId,
      sessionId,
      argsHash,
      now: at.toISOString(),
    })
    // Another tab won the claim, the session changed, or the card shows other arguments.
    if (!claimed) {
      const fresh = await deps.askActions!.get(workspace.id, record.id)
      throw fresh && fresh.status !== 'proposed'
        ? notPending(fresh)
        : new HttpError(409, 'ACTION_MISMATCH', 'errors.validation')
    }
    const outcome = await executeAskWrite({
      app,
      authorization: c.req.header('authorization') ?? '',
      workspaceId: workspace.id,
      actorId: userId,
      proposalId: record.id,
      tool,
      args: claimed.args,
    })
    if (outcome.state === 'done') {
      await deps.askActions!.finish(workspace.id, record.id, {
        status: 'confirmed',
        result: { href: outcome.href },
      })
      await actionAudit(repo, record, 'ask_aera_action_confirmed', userId, at)
    } else {
      const failure = {
        denied: 'PERMISSION_DENIED',
        conflict: 'VERSION_CONFLICT',
        not_found: 'NOT_FOUND',
        invalid: 'INVALID',
        unknown: 'UNKNOWN_OUTCOME',
      }[outcome.state]
      await deps.askActions!.finish(workspace.id, record.id, {
        status: outcome.state === 'unknown' ? 'unknown' : 'failed',
        failure,
      })
      await actionAudit(repo, record, 'ask_aera_action_failed', userId, at, { failure })
    }
    const saved = (await deps.askActions!.get(workspace.id, record.id))!
    const status =
      outcome.state === 'done'
        ? 200
        : outcome.state === 'denied'
          ? 403
          : outcome.state === 'conflict'
            ? 409
            : outcome.state === 'not_found'
              ? 404
              : outcome.state === 'invalid'
                ? 422
                : 502
    return c.json({ action: pendingActionDto(saved) }, status)
  })

  app.post('/workspaces/:workspaceId/ask-aera/actions/:actionId/reject', async (c) => {
    const { record, userId, repo, at } = await actionAccess(c)
    if (record.status !== 'proposed') throw notPending(record)
    const closed = await deps.askActions!.close({
      workspaceId: record.workspaceId,
      id: record.id,
      actorId: userId,
      status: 'rejected',
      now: at.toISOString(),
    })
    if (!closed) throw new HttpError(409, 'ACTION_NOT_PENDING', 'errors.validation')
    await actionAudit(repo, record, 'ask_aera_action_rejected', userId, at)
    return c.json({ action: pendingActionDto(closed) })
  })

  /** «Изменить»: the old proposal is superseded and a new one with a new hash is created. */
  app.post('/workspaces/:workspaceId/ask-aera/actions/:actionId/revise', async (c) => {
    const { record, userId, sessionId, actorRole, repo, workspace, at } = await actionAccess(c)
    if (record.status !== 'proposed') throw notPending(record)
    const body = await jsonObject(c)
    const patch = body['patch']
    if (!patch || typeof patch !== 'object' || Array.isArray(patch))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { patch: 'INVALID' })
    const locale: AskAeraLocale = body['locale'] === 'en' ? 'en' : 'ru'
    const executor = createLoopbackExecutor({
      app,
      authorization: c.req.header('authorization') ?? '',
      workspaceId: workspace.id,
      actorId: userId,
      role: actorRole,
      locale,
      at,
    })
    // A message or a draft: only its text changes; the new card has a new hash and the old
    // one can no longer be confirmed.
    const textTool = record.tool in ASK_SEND_TOOLS || record.tool === 'broadcast.draft'
    const newText = (patch as Record<string, unknown>)['body']
    if (
      textTool &&
      (Object.keys(patch).some((key) => key !== 'body') ||
        typeof newText !== 'string' ||
        !newText.trim() ||
        newText.length > 2000)
    )
      throw new HttpError(422, 'ACTION_REVISION_INVALID', 'errors.validation', { patch: 'INVALID' })
    const textRevision = (): AskActionProposal => {
      const text = (newText as string).trim()
      const old = record.preview as AskActionProposal['preview'] & {
        editable?: AskActionProposal['editable']
      }
      return {
        tool: record.tool as AskActionProposal['tool'],
        args: { ...record.args, text },
        preview: old.message ? { ...old, message: { ...old.message, text } } : old,
        editable: (old.editable ?? []).map((field) =>
          field.key === 'body' ? { ...field, value: text } : field,
        ),
      }
    }
    const revised = textTool
      ? textRevision()
      : await reviseAskAction({
          // A text tool was handled above, so this is one of the own-CRM writes.
          tool: record.tool as Parameters<typeof reviseAskAction>[0]['tool'],
          args: record.args,
          patch: patch as Record<string, unknown>,
          executor,
          at,
          timeZone: workspace.timezone || 'UTC',
          locale,
        })
    if ('error' in revised)
      throw new HttpError(422, 'ACTION_REVISION_INVALID', 'errors.validation', { patch: 'INVALID' })
    const superseded = await deps.askActions!.close({
      workspaceId: workspace.id,
      id: record.id,
      actorId: userId,
      status: 'superseded',
      now: at.toISOString(),
    })
    if (!superseded) throw new HttpError(409, 'ACTION_NOT_PENDING', 'errors.validation')
    const oldPreview = record.preview as AskActionProposal['preview']
    const next: AskPendingActionRecord = {
      ...record,
      id: randomUUID(),
      sessionId,
      args: revised.args,
      argsHash: actionHash(revised.tool, revised.args),
      preview: {
        ...revised.preview,
        target: revised.preview.target ?? oldPreview.target ?? null,
        editable: revised.editable,
      },
      status: 'proposed',
      createdAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + askActionTtlFor(record.risk)).toISOString(),
      decidedAt: null,
      result: null,
      failure: null,
    }
    await deps.askActions!.create(next)
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId: userId,
      action: 'ask_aera_action_proposed',
      targetType: 'ask_pending_action',
      targetId: next.id,
      at: at.toISOString(),
      details: {
        origin: 'ask_aera',
        tool: next.tool,
        risk: 'T1',
        proposalId: next.id,
        revisedFrom: record.id,
      },
    })
    return c.json({ action: pendingActionDto(next) }, 201)
  })

  app.post('/workspaces/:workspaceId/ask-aera', async (c) => {
    // Chat may contain customer-specific financial or explicitly consented
    // provider fields. HTTP intermediaries and browsers must not cache it.
    c.header('Cache-Control', 'no-store, private')
    const { repo, workspace, userId, sessionId, actorRole } = await requireWorkspaceRead(c)
    // One count per question in the shared store, so the limit holds across API instances.
    const askedAt = now().getTime()
    const windowStart = askedAt - (askedAt % 60_000)
    const asked = await askRateWindows.hit({
      key: `ask:${userId}`,
      windowStart: new Date(windowStart).toISOString(),
      now: new Date(askedAt).toISOString(),
    })
    if (asked > ASK_QUESTIONS_PER_MINUTE) {
      const seconds = Math.max(1, Math.ceil((windowStart + 60_000 - askedAt) / 1000))
      c.header('Retry-After', String(seconds))
      throw new HttpError(429, 'ASK_RATE_LIMITED', 'errors.askRateLimited', {
        retryAfterSeconds: String(seconds),
      })
    }
    await requireProductAccess(workspace.id, 'write', {
      ...(deps.billing ? { billing: deps.billing } : {}),
      now,
    })
    if (!deps.aiRequests)
      throw new HttpError(503, 'AI_REQUEST_METER_UNAVAILABLE', 'errors.aiRequestsUnavailable')

    const body = await jsonObject(c)
    const message = stringField(body, 'message', { max: 500 })!.trim()
    if (!message)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { message: 'REQUIRED' })
    const requestedLocale = stringField(body, 'locale', { max: 2, optional: true }) ?? 'ru'
    if (requestedLocale !== 'ru' && requestedLocale !== 'en')
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { locale: 'INVALID' })
    const locale: AskAeraLocale = requestedLocale
    const askContext = parseAskAeraContext(body)
    const about = parseAskAbout(body)
    // «Почему изменилось?» asked from a paid-revenue widget is the revenue investigation: the
    // period comparison and the top drivers, not a restated number. The cascade reads the
    // widget's metric and period from the question it is given.
    const cascadeMessage =
      about?.metricId && ASK_INVESTIGATED_METRICS.has(about.metricId) && ASK_WHY.test(message)
        ? locale === 'ru'
          ? `Почему изменилась выручка за ${about.days ?? 30} дней?`
          : `Why did revenue change over ${about.days ?? 30} days?`
        : message
    const attachments = parseAskAttachments(body)
    // A question with files is always answered by the model from the files plus Core facts.
    // Write requests and questions about the assistant itself keep their fixed Core answers.
    const fileQuestion =
      attachments.length > 0 &&
      !isExternalWriteRequest(message) &&
      !asksAboutAssistantOrigin(message)
    if (fileQuestion && !cloudRu)
      throw new HttpError(503, 'ASK_ATTACHMENTS_UNAVAILABLE', 'errors.aiRequestsUnavailable')
    // Product questions go to the model with real catalog/stock/sales facts when both the
    // model and the archive reader are available (user decision 11.11.2026).
    const modelAnswersProducts = Boolean(cloudRu && deps.askProductFacts)

    // Deterministic answers spend a request themselves; a file question must not pay twice.
    const result = fileQuestion
      ? null
      : await answerWorkspaceQuestion({
          modelAnswersProducts,
          repo,
          message: cascadeMessage,
          locale,
          at: now(),
          aiRequests: deps.aiRequests,
          actorId: userId,
          actorRole,
          ...(deps.moyskladScopeReader ? { scopeReader: deps.moyskladScopeReader } : {}),
          ...(deps.askFieldReader ? { fieldReader: deps.askFieldReader } : {}),
          ...(deps.sourceNativeRead ? { liveRestReader: deps.sourceNativeRead } : {}),
          ...(Object.keys(askContext).length > 0 ? { context: askContext } : {}),
        })
    // A long semantic-layer query cannot authorize a response using a role or
    // session captured before a downgrade, logout or subscription freeze.
    const assertCurrentAskAccess = async () => {
      const fresh = await requireWorkspaceRead(c)
      if (fresh.userId !== userId || fresh.sessionId !== sessionId || fresh.actorRole !== actorRole)
        throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      await requireProductAccess(workspace.id, 'write', {
        ...(deps.billing ? { billing: deps.billing } : {}),
        now,
      })
    }
    await assertCurrentAskAccess()

    if (result?.state === 'meter-unavailable')
      throw new HttpError(503, 'AI_REQUEST_METER_UNAVAILABLE', 'errors.aiRequestsUnavailable')
    if (result?.state === 'limit')
      throw new HttpError(429, 'AI_REQUEST_LIMIT_REACHED', 'errors.aiRequestLimitReached', {
        used: String(result.usage.used),
        limit: String(result.usage.limit),
        remaining: String(result.usage.remaining),
        periodEnd: result.usage.periodEnd,
      })
    if (result?.state === 'frozen')
      throw new HttpError(403, 'PRODUCT_ACCESS_BLOCKED', 'errors.productAccessBlocked')
    if (result?.state === 'not-found')
      throw new HttpError(
        404,
        result.code,
        result.code === 'BRIEF_NOT_FOUND' ? 'errors.briefNotFound' : 'errors.insightNotFound',
      )
    // A file question has no deterministic Core answer; the model fills this in below.
    const coreResponse: AskAeraResponseDto = result
      ? result.response
      : {
          workspaceId: workspace.id,
          recognized: true,
          kind: 'open',
          answer: '',
          periodDays: null,
          sources: [],
          aiRequests: null,
          context: { briefId: null, insightId: null, metricKeys: [], evidence: [] },
        }

    // The owner can inspect an archive grant in AERA without consenting to
    // disclose that inventory to a third-party language model.
    const isArchiveScopeAnswer =
      moyskladScopeQuestion(message) !== null && coreResponse.kind === 'open'
    const archiveAnswerFromHistory =
      /Владелец AERA разрешил архивное чтение|Сохранённые строки \/ число, сообщённое API|Страницы прочитаны до конца для \d+ из \d+|Owner approved archive reads|Stored rows \/ API-reported totals/iu
    // Only prior free-form Q/A pairs may be reused by the model. The old
    // filter also forwarded deterministic insight/brief/metric answers whose
    // server-side text may contain names that were NEVER approved for AI use.
    const modelSafeHistory = (
      turns: ReadonlyArray<{
        role: 'user' | 'assistant'
        text: string
        kind: string | null
      }>,
    ) => {
      const safe: Array<{ role: 'user' | 'assistant'; text: string; kind: string | null }> = []
      let question: { role: 'user' | 'assistant'; text: string; kind: string | null } | null = null
      for (const turn of turns) {
        if (turn.role === 'user') {
          question = turn
          continue
        }
        if (
          question &&
          turn.kind === 'open' &&
          moyskladScopeQuestion(question.text) === null &&
          (modelAnswersProducts || !isProductSalesRankingQuestion(question.text)) &&
          !archiveAnswerFromHistory.test(turn.text)
        ) {
          safe.push(question, turn)
        }
        question = null
      }
      return safe
    }

    const remember = async (response: AskAeraResponseDto): Promise<AskAeraResponseDto> => {
      await assertCurrentAskAccess()
      // "first_party_answer" is NOT a grant for storing provider or
      // individually inspected canonical values in persistent chat history.
      // Do not even persist the user's field-selection request: history is a
      // separate processing purpose and could later be queried or exported.
      if (askRestNativeQuestion(message) || askConsentedRecordDetailQuestion(message))
        return response
      if (!deps.askHistory) return response
      const at = now()
      try {
        await deps.askHistory.append([
          {
            id: randomUUID(),
            workspaceId: workspace.id,
            userId,
            sessionId,
            role: 'user',
            // History keeps the file names, never the file content.
            text: historyTextWithAttachments(message, attachments),
            kind: null,
            createdAt: at.toISOString(),
          },
          {
            id: randomUUID(),
            workspaceId: workspace.id,
            userId,
            sessionId,
            role: 'assistant',
            text: response.answer,
            // Keep the first-party history visible but explicitly mark grant
            // replies as source metadata so model-bound history excludes them.
            kind: isArchiveScopeAnswer ? 'sources' : response.kind,
            // The cards come back with the history (ADR-025 step 6); grant/scope replies keep text only.
            ...(response.blocks?.length && !isArchiveScopeAnswer
              ? { blocks: historyBlocks(response.blocks) }
              : {}),
            createdAt: new Date(at.getTime() + 1).toISOString(),
          },
        ])
      } catch (error) {
        console.error(
          '[ask-aera] history write failed:',
          error instanceof Error ? error.message : error,
        )
      }
      return response
    }

    // ADR-025 step 8: a message to clients (≤20 recipients, exact text, 10-minute card) or a
    // broadcast DRAFT. Recipients are resolved and scope-checked one by one; nothing is sent
    // until the person presses «Да» on the card. A request to start a broadcast is refused.
    const sendIntent =
      (deps.askAgent?.enabled ?? process.env['AERA_ASK_AGENT'] === 'true') &&
      deps.askActions &&
      c.req.header('authorization') &&
      !fileQuestion &&
      Object.keys(askContext).length === 0 &&
      !namesOutsideSystem(message)
        ? parseAskSendIntent(message)
        : null
    if (sendIntent && deps.askActions) {
      const at = now()
      const reply = async (text: string) =>
        c.json<AskAeraResponseDto>(
          await remember({
            ...coreResponse,
            recognized: true,
            kind: 'open',
            answer: text,
            aiRequests: null,
            blocks: [{ type: 'text', md: text }],
          }),
        )
      if (sendIntent.tool === 'broadcast.start')
        return reply(
          locale === 'ru'
            ? 'Запускать рассылку из Ask нельзя: я могу только подготовить черновик. Проверить аудиторию и запустить её можно в разделе «Маркетинг».'
            : 'Ask cannot start a broadcast; it can only prepare a draft. Check the audience and start it in Marketing.',
        )
      const requires: readonly WorkspacePermission[] =
        sendIntent.tool === 'broadcast.draft'
          ? ASK_WRITE_TOOLS['broadcast.draft'].requires
          : ASK_SEND_TOOLS[sendIntent.tool].requires
      if (!requires.every((permission) => workspaceRoleHasPermission(actorRole, permission)))
        return reply(
          locale === 'ru' ? 'У вашей роли нет права на это действие.' : 'Your role cannot do this.',
        )
      const executor = createLoopbackExecutor({
        app,
        authorization: c.req.header('authorization')!,
        workspaceId: workspace.id,
        actorId: userId,
        role: actorRole,
        locale,
        at,
      })
      const proposal = await proposeAskSend({
        intent: sendIntent,
        executor,
        locale,
        maxRecipients: ASK_SEND_MAX_RECIPIENTS,
        scope: (contactIds, objectType) =>
          scopedRecipientContacts({
            policies: deps.askAccessPolicies,
            crm: deps.askCrm as Parameters<typeof scopedRecipientContacts>[0]['crm'],
            workspaceId: workspace.id,
            actorId: userId,
            role: actorRole,
            contactIds,
            ...(objectType ? { objectType } : {}),
          }),
      })
      await assertCurrentAskAccess()
      if ('error' in proposal) return reply(proposal.error)
      const record: AskPendingActionRecord = {
        id: randomUUID(),
        workspaceId: workspace.id,
        actorId: userId,
        sessionId,
        tool: proposal.tool,
        risk: proposal.risk,
        args: proposal.args,
        argsHash: actionHash(proposal.tool, proposal.args),
        preview: { ...proposal.preview, editable: proposal.editable },
        status: 'proposed',
        createdAt: at.toISOString(),
        expiresAt: new Date(at.getTime() + askActionTtlFor(proposal.risk)).toISOString(),
        decidedAt: null,
        result: null,
        failure: null,
      }
      await deps.askActions.create(record)
      await repo.appendAudit({
        id: `audit_${randomUUID()}`,
        actorId: userId,
        action: 'ask_aera_action_proposed',
        targetType: 'ask_pending_action',
        targetId: record.id,
        at: at.toISOString(),
        details: {
          origin: 'ask_aera',
          tool: record.tool,
          risk: record.risk,
          proposalId: record.id,
          recipients: proposal.preview.message?.to.length ?? 0,
        },
      })
      const lead =
        locale === 'ru'
          ? record.risk === 'T2'
            ? 'Проверьте получателей и текст — сообщение уйдёт только после «Да».'
            : 'Проверьте черновик — он сохранится только после «Да» и никому не отправится.'
          : record.risk === 'T2'
            ? 'Check the recipients and the text — nothing is sent until you press «Yes».'
            : 'Check the draft — it is saved only after «Yes» and sent to nobody.'
      return c.json<AskAeraResponseDto>(
        await remember({
          ...coreResponse,
          recognized: true,
          kind: 'open',
          answer: `${lead} ${proposal.preview.title}.`,
          aiRequests: null,
          blocks: [
            { type: 'text', md: lead },
            { type: 'action', pendingAction: pendingActionDto(record) },
          ],
        }),
      )
    }

    // ADR-025 step 7: an internal write the person asked for becomes a proposal card. It runs
    // only after a button confirmation through the same route; a typed «да» never confirms.
    // Writes naming an outside system keep the fail-closed answer below.
    const writeIntent =
      (deps.askAgent?.enabled ?? process.env['AERA_ASK_AGENT'] === 'true') &&
      deps.askActions &&
      c.req.header('authorization') &&
      !fileQuestion &&
      Object.keys(askContext).length === 0 &&
      !namesOutsideSystem(message)
        ? parseAskWriteIntent(message)
        : null
    if (writeIntent && deps.askActions) {
      const at = now()
      const timeZone = workspace.timezone || 'UTC'
      const executor = createLoopbackExecutor({
        app,
        authorization: c.req.header('authorization')!,
        workspaceId: workspace.id,
        actorId: userId,
        role: actorRole,
        locale,
        at,
      })
      const allowed = ASK_WRITE_TOOLS[writeIntent.tool].requires.every((permission) =>
        workspaceRoleHasPermission(actorRole, permission),
      )
      const proposal = allowed
        ? await proposeAskAction({ intent: writeIntent, executor, at, timeZone, locale })
        : {
            error:
              locale === 'ru'
                ? 'У вашей роли нет права на это действие.'
                : 'Your role cannot do this.',
          }
      await assertCurrentAskAccess()
      if ('error' in proposal)
        return c.json<AskAeraResponseDto>(
          await remember({
            ...coreResponse,
            recognized: true,
            kind: 'open',
            answer: proposal.error,
            aiRequests: null,
            blocks: [{ type: 'text', md: proposal.error }],
          }),
        )
      const record: AskPendingActionRecord = {
        id: randomUUID(),
        workspaceId: workspace.id,
        actorId: userId,
        sessionId,
        tool: proposal.tool,
        risk: 'T1',
        args: proposal.args,
        argsHash: actionHash(proposal.tool, proposal.args),
        preview: { ...proposal.preview, editable: proposal.editable },
        status: 'proposed',
        createdAt: at.toISOString(),
        expiresAt: new Date(at.getTime() + askActionTtlFor('T1')).toISOString(),
        decidedAt: null,
        result: null,
        failure: null,
      }
      await deps.askActions.create(record)
      await repo.appendAudit({
        id: `audit_${randomUUID()}`,
        actorId: userId,
        action: 'ask_aera_action_proposed',
        targetType: 'ask_pending_action',
        targetId: record.id,
        at: at.toISOString(),
        details: { origin: 'ask_aera', tool: record.tool, risk: 'T1', proposalId: record.id },
      })
      const lead =
        locale === 'ru'
          ? 'Проверьте и подтвердите — без подтверждения ничего не изменится.'
          : 'Check and confirm — nothing changes until you do.'
      return c.json<AskAeraResponseDto>(
        await remember({
          ...coreResponse,
          recognized: true,
          kind: 'open',
          answer: `${lead} ${proposal.preview.title}.`,
          aiRequests: null,
          blocks: [
            { type: 'text', md: lead },
            { type: 'action', pendingAction: pendingActionDto(record) },
          ],
        }),
      )
    }

    // Security response is server-authoritative. No LLM is allowed to rewrite,
    // weaken or imply execution of an unconfirmed external CRM operation.
    if (coreResponse.kind === 'confirmation_required')
      return c.json<AskAeraResponseDto>(await remember(coreResponse))

    // Scope/grant answers remain first-party only; never rewrite them with a model.
    if (!fileQuestion && moyskladScopeQuestion(message) && coreResponse.kind === 'open')
      return c.json<AskAeraResponseDto>(await remember(coreResponse))

    // Without the model the coverage verdict stays deterministic: nothing may improvise
    // a ranking from generic revenue/deal counts (the iPhone bug).
    if (
      !cloudRu &&
      !fileQuestion &&
      isProductSalesRankingQuestion(message) &&
      coreResponse.kind === 'open'
    )
      return c.json<AskAeraResponseDto>(await remember(coreResponse))

    if (asksAboutAssistantOrigin(message))
      // The provider and model behind AERA are confidential; this answer never reaches a model.
      return c.json<AskAeraResponseDto>(
        await remember({
          ...coreResponse,
          recognized: true,
          kind: 'help',
          answer: assistantIdentityAnswer(locale),
          periodDays: null,
          sources: [],
        }),
      )

    // ADR-025: the Ask agent answers money, deals and tasks questions with read tools that call
    // the existing routes as this user. Priority detectors above keep their fixed answers; any
    // decline or failure falls through to the current path unchanged.
    const agentEnabled = deps.askAgent?.enabled ?? process.env['AERA_ASK_AGENT'] === 'true'
    const authorization = c.req.header('authorization')
    if (
      agentEnabled &&
      authorization &&
      !fileQuestion &&
      Object.keys(askContext).length === 0 &&
      !askRestNativeQuestion(message) &&
      !askConsentedRecordDetailQuestion(message) &&
      // A question asked from an entity or widget is about it, whatever the cascade guessed.
      !coreResponse.investigation &&
      (about
        ? coreResponse.kind !== 'sources'
        : coreResponse.kind === 'help' || coreResponse.kind === 'metric') &&
      !isProductSalesRankingQuestion(message) &&
      !stockQuestion(message) &&
      moyskladCatalogQuestion(message) === null
    ) {
      const at = now()
      const alreadyPaid = coreResponse.aiRequests !== null
      const usage = alreadyPaid ? null : await deps.aiRequests.getUsage(workspace.id, at)
      // Without credits left the agent still answers, from Core facts only and free of charge.
      const configuredModel =
        deps.askAgent?.model !== undefined
          ? deps.askAgent.model
          : cloudRu
            ? ({
                json: (request) =>
                  completeAgentJsonWithCloudRu({
                    system: request.system,
                    user: request.user,
                    temperature: request.temperature,
                    maxTokens: request.maxTokens,
                    config: cloudRu,
                    tier: request.stage === 'router' ? 'fast' : 'quality',
                    onUsage: recordAskSpend(workspace.id, at),
                  }),
              } satisfies AskAgentModel)
            : null
      const model: AskAgentModel | null =
        configuredModel && (alreadyPaid || (usage?.remaining ?? 0) > 0)
          ? {
              // Facts never reach the model after a role loss, logout or freeze.
              json: async (request) => {
                await assertCurrentAskAccess()
                return configuredModel.json(request)
              },
            }
          : null
      try {
        const recent = deps.askHistory
          ? (await deps.askHistory.listSession(workspace.id, userId, sessionId, ASK_CONTEXT_TURNS))
              .filter((turn) => turn.role === 'assistant')
              .map((turn) => turn.text)
          : []
        // The entity is read only inside the asker's record scope (permission sets included);
        // an entity outside it is not read and the answer says so.
        let aboutCalls: Array<{ tool: string; args: Record<string, unknown> }> = []
        let aboutDenied = false
        if (about?.ref) {
          const { allowed } = await scopedRecipientContacts({
            policies: deps.askAccessPolicies,
            crm: deps.askCrm as Parameters<typeof scopedRecipientContacts>[0]['crm'],
            workspaceId: workspace.id,
            actorId: userId,
            role: actorRole,
            contactIds: [about.ref.id],
            objectType: about.ref.object,
          })
          if (allowed.has(about.ref.id))
            aboutCalls.push({
              tool: 'records.get',
              args: { object: about.ref.object, id: about.ref.id },
            })
          else aboutDenied = true
        }
        if (about?.metricId)
          aboutCalls.push({
            tool: 'metrics.values',
            args: {
              metricIds: [about.metricId],
              period: { days: about.days ?? 30 },
              series: true,
            },
          })
        aboutCalls = aboutCalls.slice(0, 2)
        const agent = await runAskAgent({
          ...(aboutCalls.length ? { about: { calls: aboutCalls } } : {}),
          modelView: await readAskModelView(repo),
          question: message,
          locale,
          role: actorRole,
          at,
          model,
          recentAnswers: recent,
          executor: createLoopbackExecutor({
            app,
            authorization,
            workspaceId: workspace.id,
            actorId: userId,
            role: actorRole,
            locale,
            at,
            audit: (event) =>
              recordValueEvent(repo, {
                actorId: userId,
                kind: 'ASK_AERA',
                targetType: 'ask_aera_tool',
                targetId: workspace.id,
                at,
                details: event,
              }),
          }),
        })
        if (agent && aboutDenied) {
          const note =
            locale === 'ru'
              ? 'Запись, из которой задан вопрос, вам недоступна — ответ без неё.'
              : 'The record the question was asked from is not available to you; answered without it.'
          agent.blocks.push({ type: 'caveats', sources: [], limitations: [note] })
        }
        if (agent) {
          await assertCurrentAskAccess()
          // One question is one credit whatever the number of steps; a Core-only answer is free.
          const spent =
            alreadyPaid || !agent.usedModel
              ? coreResponse.aiRequests
              : (
                  await deps.aiRequests.consume(workspace.id, at, {
                    key: `ask:${workspace.id}:${userId}:${randomUUID()}`,
                    force: true,
                  })
                ).usage
          return c.json<AskAeraResponseDto>(
            await remember({
              workspaceId: workspace.id,
              recognized: true,
              kind: 'open',
              answer: agent.answer,
              periodDays: 'days' in agent.route.period ? agent.route.period.days : null,
              sources: [],
              aiRequests: spent,
              context: { briefId: null, insightId: null, metricKeys: [], evidence: [] },
              blocks: agent.blocks,
              followUps: agent.followUps,
            }),
          )
        }
      } catch (error) {
        await assertCurrentAskAccess()
        console.error(
          '[ask-agent] failed; using the current Ask path:',
          error instanceof Error ? error.name : 'unknown',
        )
      }
    }

    // User decision 12.11.2026: every data question is answered by the model, in its own
    // words, from all imported data. Core's computed answer for the question (metric,
    // changes, sources, products) is handed to the model as one more verified fact, so the
    // numbers stay Core's while the reply is no longer a fixed template. Owner field reads
    // by id stay first-party; they carry their own disclosure grant.
    const coreAnswerFact =
      coreResponse.recognized && coreResponse.answer.trim() ? coreResponse.answer.trim() : null
    const modelAnswers =
      cloudRu &&
      (fileQuestion ||
        (coreResponse.kind === 'help' && !coreResponse.recognized) ||
        (coreAnswerFact !== null &&
          !askRestNativeQuestion(message) &&
          !askConsentedRecordDetailQuestion(message)))
    // A deterministic Core answer has already spent this question's request.
    const alreadyPaid = coreResponse.aiRequests !== null
    if (cloudRu && modelAnswers) {
      // Free-form question: answered by the model from verified Core facts. The quota is spent
      // only after the model has answered, so a provider failure never costs the customer.
      const at = now()
      const usage = await deps.aiRequests.getUsage(workspace.id, at)
      const inFlight = inFlightOpenRequests.get(workspace.id) ?? 0
      if (!alreadyPaid && usage.remaining - inFlight <= 0)
        throw new HttpError(429, 'AI_REQUEST_LIMIT_REACHED', 'errors.aiRequestLimitReached', {
          used: String(usage.used),
          limit: String(usage.limit),
          remaining: String(Math.max(0, usage.remaining - inFlight)),
          periodEnd: usage.periodEnd,
        })
      if (!alreadyPaid) inFlightOpenRequests.set(workspace.id, inFlight + 1)
      try {
        const open = await openQuestionFacts({
          repo,
          at,
          locale,
          actorRole,
          question: message,
          ...(deps.askProductFacts ? { productReader: deps.askProductFacts } : {}),
          ...(deps.askCrm ? { crmReader: deps.askCrm } : {}),
          ...(deps.askAccessPolicies ? { accessPolicies: deps.askAccessPolicies } : {}),
          actorId: userId,
          ...(deps.askOwnerName ? { ownerName: deps.askOwnerName } : {}),
        })
        const history = deps.askHistory
          ? await deps.askHistory.listSession(workspace.id, userId, sessionId, ASK_CONTEXT_TURNS)
          : []
        // Do not send generated facts to an external model after role loss.
        await assertCurrentAskAccess()
        const facts = coreAnswerFact
          ? `${open.facts}\n\nAERA's own calculation for this exact question (authoritative; use these numbers and periods as given, explain them in your own words):\n${coreAnswerFact.slice(0, 6000)}`
          : open.facts
        const answer = await answerOpenWithCloudRu({
          question: message,
          facts,
          history: modelSafeHistory(history).map((turn) => ({
            role: turn.role,
            text: turn.text,
          })),
          locale,
          config: cloudRu,
          onUsage: recordAskSpend(workspace.id, at),
          ...(fileQuestion ? { attachments } : {}),
        })
        await assertCurrentAskAccess()
        const spent = alreadyPaid
          ? coreResponse.aiRequests
          : (await deps.aiRequests.consume(workspace.id, at)).usage
        return c.json<AskAeraResponseDto>(
          await remember({
            ...coreResponse,
            recognized: true,
            kind: 'open',
            answer,
            periodDays: coreAnswerFact
              ? (coreResponse.periodDays ?? open.periodDays)
              : open.periodDays,
            sources:
              coreAnswerFact && coreResponse.sources.length ? coreResponse.sources : open.sources,
            aiRequests: spent,
          }),
        )
      } catch (error) {
        // Do not turn a revoked session/role or frozen subscription into a
        // successful fallback response: the catch also covers security gates.
        await assertCurrentAskAccess()
        console.error(
          '[ask-aera] Cloud.ru open answer failed; using semantic help:',
          error instanceof Error ? error.message : error,
        )
        // There is no Core answer to fall back to for a question about attached files.
        if (fileQuestion)
          throw new HttpError(503, 'ASK_ATTACHMENTS_UNAVAILABLE', 'errors.aiRequestsUnavailable')
        return c.json<AskAeraResponseDto>(await remember(coreResponse))
      } finally {
        if (!alreadyPaid) {
          const current = (inFlightOpenRequests.get(workspace.id) ?? 1) - 1
          if (current <= 0) inFlightOpenRequests.delete(workspace.id)
          else inFlightOpenRequests.set(workspace.id, current)
        }
      }
    }

    // Without the model (or for owner field reads) Core's own answer is returned as is.
    return c.json<AskAeraResponseDto>(await remember(coreResponse))
  })
}
