import type { AuthService } from '@aera/auth'
import type { DrizzleMoyskladReadStore } from '@aera/db'
import type { AskAeraHistoryDto, AskAeraLocale, AskAeraResponseDto } from '@aera/contracts/ask-aera'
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
  type BillingReader,
  type ForecastSnapshotStore,
  type FreeAccessLifecycle,
  type InsightStateStore,
  type OnboardingReader,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import {
  answerWorkspaceQuestion,
  openQuestionFacts,
  verifiedFactsForLlm,
  type AskAeraQuestionContext,
} from './ask-aera'
import {
  answerOpenWithCloudRu,
  asksAboutAssistantOrigin,
  assistantIdentityAnswer,
  cloudRuFoundationModelsConfigFromEnv,
  improveWithCloudRu,
  type CloudRuFoundationModelsConfig,
  type LlmUsage,
} from './gigachat'
import { registerPaymentCheckRoutes } from './payment-check'
import { isProductSalesRankingQuestion } from './ask-aera-product-coverage'
import { isSourceArchiveCoverageQuestion } from './ask-aera-source-coverage'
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

export type EffectiveEntitlementRouteDeps = {
  auth: AuthService
  store: TenantStore
  billing?: BillingReader
  /** Historical compatibility only; TrialGrant no longer participates in access decisions. */
  onboarding?: OnboardingReader
  aiRequests?: AiRequestMeter
  /** Consent-aware metadata only, never decrypted provider records or a model upload. */
  moyskladArchive?: Pick<DrizzleMoyskladReadStore, 'grantedCoverage'>
  /** Volume of model work (tokens) per workspace; never prompts or answers. */
  aiSpend?: AiSpendLedger
  freeAccess?: FreeAccessLifecycle
  insightStates?: InsightStateStore
  forecastSnapshots?: ForecastSnapshotStore
  cloudRu?: CloudRuFoundationModelsConfig
  /** Persisted Ask AERA turns. The model only sees turns from the caller's current login session. */
  askHistory?: AskAeraHistoryStore
  /** Authoritative Revenue Control checkout projection or server-owned per-workspace resolver. */
  checkout?: RevenueControlCheckoutSource
  /** Legacy UI signal only. It must never be used as Revenue Control checkout authority. */
  paymentsEnabled?: boolean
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

  app.get('/workspaces/:workspaceId/ask-aera/history', async (c) => {
    const { workspace, userId, sessionId } = await requireWorkspaceRead(c)
    const messages = deps.askHistory
      ? await deps.askHistory.listRecent(workspace.id, userId, ASK_HISTORY_LIMIT)
      : []
    return c.json<AskAeraHistoryDto>({
      workspaceId: workspace.id,
      messages: messages.map((message) => ({
        id: message.id,
        role: message.role,
        text: message.text,
        kind: message.kind,
        createdAt: message.createdAt,
        currentSession: message.sessionId === sessionId,
      })),
    })
  })

  app.post('/workspaces/:workspaceId/ask-aera', async (c) => {
    const { repo, workspace, userId, sessionId, actorRole } = await requireWorkspaceRead(c)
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

    const result = await answerWorkspaceQuestion({
      repo,
      message,
      locale,
      at: now(),
      aiRequests: deps.aiRequests,
      actorId: userId,
      actorRole,
      ...(deps.moyskladArchive && actorRole === 'owner'
        ? { readSourceCoverage: (connectionId: string) =>
            deps.moyskladArchive!.grantedCoverage({
              workspaceId: workspace.id, connectionId, at: now().toISOString(),
            }) }
        : {}),
      ...(Object.keys(askContext).length > 0 ? { context: askContext } : {}),
    })
    if (result.state === 'meter-unavailable')
      throw new HttpError(503, 'AI_REQUEST_METER_UNAVAILABLE', 'errors.aiRequestsUnavailable')
    if (result.state === 'limit')
      throw new HttpError(429, 'AI_REQUEST_LIMIT_REACHED', 'errors.aiRequestLimitReached', {
        used: String(result.usage.used),
        limit: String(result.usage.limit),
        remaining: String(result.usage.remaining),
        periodEnd: result.usage.periodEnd,
      })
    if (result.state === 'frozen')
      throw new HttpError(403, 'PRODUCT_ACCESS_BLOCKED', 'errors.productAccessBlocked')
    if (result.state === 'not-found')
      throw new HttpError(
        404,
        result.code,
        result.code === 'BRIEF_NOT_FOUND' ? 'errors.briefNotFound' : 'errors.insightNotFound',
      )

    const remember = async (response: AskAeraResponseDto): Promise<AskAeraResponseDto> => {
      // Archive permission inventory is not cleared for model disclosure.
      if (!deps.askHistory || isSourceArchiveCoverageQuestion(message)) return response
      const at = now()
      try {
        await deps.askHistory.append([
          {
            id: randomUUID(),
            workspaceId: workspace.id,
            userId,
            sessionId,
            role: 'user',
            text: message,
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
            kind: response.kind,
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

    // Security response is server-authoritative. No LLM is allowed to rewrite,
    // weaken or imply execution of an unconfirmed external CRM operation.
    if (result.response.kind === 'confirmation_required')
      return c.json<AskAeraResponseDto>(await remember(result.response))

    // The coverage verdict must remain deterministic: asking a model to improvise
    // a ranking from generic revenue/deal counts would reintroduce the iPhone bug.
    if (isProductSalesRankingQuestion(message) && result.response.kind === 'open')
      return c.json<AskAeraResponseDto>(await remember(result.response))

    if (asksAboutAssistantOrigin(message))
      // The provider and model behind AERA are confidential; this answer never reaches a model.
      return c.json<AskAeraResponseDto>(
        await remember({
          ...result.response,
          recognized: true,
          kind: 'help',
          answer: assistantIdentityAnswer(locale),
          periodDays: null,
          sources: [],
        }),
      )

    if (cloudRu && result.response.kind === 'help' && !result.response.recognized) {
      // Free-form question: answered by the model from verified Core facts. The quota is spent
      // only after the model has answered, so a provider failure never costs the customer.
      const at = now()
      const usage = await deps.aiRequests.getUsage(workspace.id, at)
      if (usage.remaining <= 0)
        throw new HttpError(429, 'AI_REQUEST_LIMIT_REACHED', 'errors.aiRequestLimitReached', {
          used: String(usage.used),
          limit: String(usage.limit),
          remaining: String(usage.remaining),
          periodEnd: usage.periodEnd,
        })
      try {
        const open = await openQuestionFacts({ repo, at, locale })
        const history = deps.askHistory
          ? await deps.askHistory.listSession(workspace.id, userId, sessionId, ASK_CONTEXT_TURNS)
          : []
        const answer = await answerOpenWithCloudRu({
          question: message,
          facts: open.facts,
          // Defense in depth for older sources/permission turns in session history.
          history: history.filter((turn) =>
            turn.kind !== 'sources' && !isSourceArchiveCoverageQuestion(turn.text))
            .map((turn) => ({ role: turn.role, text: turn.text })),
          locale,
          config: cloudRu,
          onUsage: recordAskSpend(workspace.id, at),
        })
        const quota = await deps.aiRequests.consume(workspace.id, at)
        return c.json<AskAeraResponseDto>(
          await remember({
            ...result.response,
            recognized: true,
            kind: 'open',
            answer,
            periodDays: open.periodDays,
            sources: open.sources,
            aiRequests: quota.usage,
          }),
        )
      } catch (error) {
        console.error(
          '[ask-aera] Cloud.ru open answer failed; using semantic help:',
          error instanceof Error ? error.message : error,
        )
        return c.json<AskAeraResponseDto>(await remember(result.response))
      }
    }

    if (!cloudRu || !result.response.recognized || result.response.kind === 'sources')
      return c.json<AskAeraResponseDto>(await remember(result.response))

    try {
      const tier =
        result.response.kind === 'changes' ||
        result.response.kind === 'insight' ||
        result.response.kind === 'brief'
          ? 'quality'
          : 'fast'
      // The template answer plus the same business details a free question gets, so a
      // recognised question is explained with real customers and deals, not a fixed template.
      const details = await openQuestionFacts({ repo, at: now(), locale })
        .then((open) => open.facts)
        .catch(() => '')
      const boundFacts = [verifiedFactsForLlm(result.response.context), details]
        .filter(Boolean)
        .join('\n')
      const answer = await improveWithCloudRu({
        question: message,
        factualAnswer: result.response.answer,
        locale,
        tier,
        config: cloudRu,
        ...(boundFacts ? { boundFacts } : {}),
        onUsage: recordAskSpend(workspace.id, now()),
      })
      return c.json<AskAeraResponseDto>(await remember({ ...result.response, answer }))
    } catch (error) {
      console.error(
        '[ask-aera] Cloud.ru presentation failed; using semantic fallback:',
        error instanceof Error ? error.message : error,
      )
      return c.json<AskAeraResponseDto>(await remember(result.response))
    }
  })
}
