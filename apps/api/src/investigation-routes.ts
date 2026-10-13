import type { AuthService } from '@aera/auth'
import type {
  CreateInvestigationDto,
  InvestigationDto,
  InvestigationMutationDto,
  InvestigationMutationResponseDto,
  InvestigationsDto,
  InvestigationSummaryDto,
  InvestigationTimelineAppendDto,
  InvestigationTimelineEventDto,
} from '@aera/contracts/investigations'
import type { EvidenceItemDto, SignalDto } from '@aera/contracts/signals'
import {
  InvestigationStoreError,
  type AppendInvestigationRequest,
  type DrizzleInvestigationStore,
  type StoredInvestigationSummary,
  type StoredInvestigationView,
} from '@aera/db'
import {
  workspaceRoleHasPermission,
  type BillingReader,
  type OnboardingReader,
  type Period,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { parsePeriods, PeriodError } from './period'
import { requireProductAccess, type ProductAccessRequirement } from './product-access'
import { buildSignalEvidenceBundle } from './signal-evidence'

export type InvestigationRouteStore = Pick<
  DrizzleInvestigationStore,
  'list' | 'get' | 'create' | 'manage' | 'append' | 'findAppendReplay'
>

export type InvestigationRouteDeps = {
  auth: AuthService
  store: TenantStore
  investigations?: InvestigationRouteStore
  billing?: BillingReader
  onboarding?: OnboardingReader
  now?: () => Date
}

type InvestigationAuthority = {
  userId: string
  workspaceId: string
  repo: WorkspaceRepository
  historyDays: number
}

const TITLE_MAX = 240
const SUMMARY_MAX = 8_000
const TEXT_MAX = 16_000
const USER_ID_MAX = 256

function investigationError(error: unknown): never {
  if (error instanceof InvestigationStoreError) {
    if (error.code === 'INVESTIGATION_NOT_FOUND')
      throw new HttpError(404, error.code, 'errors.notFound')
    if (error.code === 'INVESTIGATION_VALIDATION_FAILED')
      throw new HttpError(400, error.code, 'errors.validation')
    if (error.code === 'INVESTIGATION_VERSION_CONFLICT')
      throw new HttpError(409, error.code, 'errors.investigationConflict', {
        ...(error.currentVersion === undefined
          ? {}
          : { currentVersion: String(error.currentVersion) }),
      })
    if (
      error.code === 'INVESTIGATION_IDEMPOTENCY_CONFLICT' ||
      error.code === 'INVESTIGATION_INVALID_STATE' ||
      error.code === 'INVESTIGATION_ACTIVE_MEMBER_REQUIRED' ||
      error.code === 'INVESTIGATION_OWNER_CANNOT_PARTICIPATE'
    )
      throw new HttpError(409, error.code, 'errors.investigationConflict')
  }
  throw error
}

function requireInvestigationStore(
  store: InvestigationRouteStore | undefined,
): InvestigationRouteStore {
  if (!store)
    throw new HttpError(503, 'INVESTIGATIONS_UNAVAILABLE', 'errors.investigationsUnavailable')
  return store
}

function idempotencyKey(c: Context<Env>): string {
  const value = c.req.header('x-aera-idempotency-key')?.trim()
  if (!value || value.length > 128)
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
      idempotencyKey: 'REQUIRED',
    })
  return value
}

function assertOnlyKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const set = new Set(allowed)
  if (Object.keys(body).some((key) => !set.has(key)))
    throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody')
}

function requiredString(
  body: Record<string, unknown>,
  key: string,
  max: number,
): string {
  const value = body[key]
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max)
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [key]: 'INVALID' })
  return value
}

function optionalNullableString(
  body: Record<string, unknown>,
  key: string,
  max: number,
): string | null | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string' || value.length > max)
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [key]: 'INVALID' })
  return value
}

function baseVersion(body: Record<string, unknown>): number {
  const value = body['baseVersion']
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1)
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
      baseVersion: 'INVALID',
    })
  return value
}

function createBody(body: Record<string, unknown>): CreateInvestigationDto {
  assertOnlyKeys(body, ['title', 'summary'])
  const title = requiredString(body, 'title', TITLE_MAX)
  const summary = optionalNullableString(body, 'summary', SUMMARY_MAX)
  return { title, ...(summary === undefined ? {} : { summary }) }
}

function manageBody(body: Record<string, unknown>): InvestigationMutationDto {
  const type = body['type']
  if (typeof type !== 'string')
    throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody', { type: 'INVALID' })
  const version = baseVersion(body)
  switch (type) {
    case 'metadata': {
      assertOnlyKeys(body, ['type', 'baseVersion', 'title', 'summary'])
      const title = body['title'] === undefined ? undefined : requiredString(body, 'title', TITLE_MAX)
      const summary = optionalNullableString(body, 'summary', SUMMARY_MAX)
      if (title === undefined && summary === undefined)
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
      return {
        type,
        baseVersion: version,
        ...(title === undefined ? {} : { title }),
        ...(summary === undefined ? {} : { summary }),
      }
    }
    case 'owner':
      assertOnlyKeys(body, ['type', 'baseVersion', 'ownerUserId'])
      return {
        type,
        baseVersion: version,
        ownerUserId: requiredString(body, 'ownerUserId', USER_ID_MAX),
      }
    case 'participant_add':
    case 'participant_remove':
      assertOnlyKeys(body, ['type', 'baseVersion', 'userId'])
      return {
        type,
        baseVersion: version,
        userId: requiredString(body, 'userId', USER_ID_MAX),
      }
    case 'resolve':
      assertOnlyKeys(body, ['type', 'baseVersion', 'conclusion'])
      return {
        type,
        baseVersion: version,
        conclusion: requiredString(body, 'conclusion', TEXT_MAX),
      }
    case 'reopen':
    case 'archive':
      assertOnlyKeys(body, ['type', 'baseVersion'])
      return { type, baseVersion: version }
    default:
      throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody', { type: 'INVALID' })
  }
}

function timelineBody(body: Record<string, unknown>): InvestigationTimelineAppendDto {
  const type = body['type']
  if (typeof type !== 'string')
    throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody', { type: 'INVALID' })
  const version = baseVersion(body)
  if (type === 'note') {
    assertOnlyKeys(body, ['type', 'baseVersion', 'text'])
    return {
      type,
      baseVersion: version,
      text: requiredString(body, 'text', TEXT_MAX),
    }
  }
  if (type === 'signal') {
    assertOnlyKeys(body, ['type', 'baseVersion', 'signalId', 'period'])
    const period = body['period']
    if (!period || typeof period !== 'object' || Array.isArray(period))
      throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody', { period: 'INVALID' })
    const periodObject = period as Record<string, unknown>
    assertOnlyKeys(periodObject, ['from', 'to'])
    return {
      type,
      baseVersion: version,
      signalId: requiredString(body, 'signalId', 256),
      period: {
        from: requiredString(periodObject, 'from', 64),
        to: requiredString(periodObject, 'to', 64),
      },
    }
  }
  throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody', { type: 'INVALID' })
}

/** Canonical request identity for replay. Current retention entitlement is checked only for new work. */
function normalizePeriodIdentity(period: Period): Period {
  const from = Date.parse(period.from)
  const to = Date.parse(period.to)
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from)
    throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() }
}

function validateNewSignalPeriod(period: Period, at: Date, historyDays: number) {
  try {
    return parsePeriods({ from: period.from, to: period.to }, at, historyDays)
  } catch (error) {
    if (error instanceof PeriodError)
      throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')
    throw error
  }
}

function summaryDto(summary: StoredInvestigationSummary): InvestigationSummaryDto {
  const investigation = summary.investigation
  return {
    id: investigation.id,
    title: investigation.title,
    summary: investigation.summary,
    status: investigation.status,
    ownerUserId: investigation.ownerUserId,
    version: investigation.version,
    participantCount: summary.participantCount,
    createdAt: investigation.createdAt,
    updatedAt: investigation.updatedAt,
    resolvedAt: investigation.resolvedAt,
    archivedAt: investigation.archivedAt,
  }
}

function investigationDto(view: StoredInvestigationView): InvestigationDto {
  return {
    investigation: view.investigation,
    participantUserIds: view.participantUserIds,
    timeline: view.timeline.map(
      (event) =>
        ({
          id: event.id,
          sequence: event.sequence,
          kind: event.kind,
          actorUserId: event.actorUserId,
          at: event.at,
          details: event.details,
        }) as InvestigationTimelineEventDto,
    ),
    signalAttachments: view.signalAttachments.map((attachment) => ({
      id: attachment.id,
      timelineEventId: attachment.timelineEventId,
      attachedBy: attachment.attachedBy,
      attachedAt: attachment.attachedAt,
      signal: attachment.signal as SignalDto,
      evidence: attachment.evidence as EvidenceItemDto[],
    })),
  }
}

export function registerInvestigationRoutes(app: Hono<Env>, deps: InvestigationRouteDeps): void {
  const now = deps.now ?? (() => new Date())

  const requireAuthority = async (
    c: Context<Env>,
    permission: WorkspacePermission,
    product: ProductAccessRequirement,
  ): Promise<InvestigationAuthority> => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (candidate) => candidate.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')

    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')

    await requireProductAccess(workspaceId, product, {
      ...(deps.billing ? { billing: deps.billing } : {}),
      ...(deps.onboarding ? { onboarding: deps.onboarding } : {}),
      now,
    })
    return {
      userId,
      workspaceId,
      repo,
      historyDays: workspace.entitlements.historyDays,
    }
  }

  app.get('/workspaces/:workspaceId/investigations', async (c) => {
    const authority = await requireAuthority(c, 'investigations.read', 'read')
    const investigations = requireInvestigationStore(deps.investigations)
    try {
      const rows = await investigations.list(authority.workspaceId)
      return c.json<InvestigationsDto>({ investigations: rows.map(summaryDto) })
    } catch (error) {
      investigationError(error)
    }
  })

  app.post('/workspaces/:workspaceId/investigations', async (c) => {
    const authority = await requireAuthority(c, 'investigations.contribute', 'write')
    const investigations = requireInvestigationStore(deps.investigations)
    const key = idempotencyKey(c)
    const mutation = createBody(await jsonObject(c))
    try {
      const result = await investigations.create({
        workspaceId: authority.workspaceId,
        actorId: authority.userId,
        idempotencyKey: key,
        mutation,
        at: now(),
      })
      return c.json<InvestigationMutationResponseDto>(
        { investigation: investigationDto(result.view), replayed: result.replayed },
        201,
      )
    } catch (error) {
      investigationError(error)
    }
  })

  app.get('/workspaces/:workspaceId/investigations/:investigationId', async (c) => {
    const authority = await requireAuthority(c, 'investigations.read', 'read')
    const investigations = requireInvestigationStore(deps.investigations)
    try {
      return c.json<InvestigationDto>(
        investigationDto(
          await investigations.get(authority.workspaceId, c.req.param('investigationId')),
        ),
      )
    } catch (error) {
      investigationError(error)
    }
  })

  app.patch('/workspaces/:workspaceId/investigations/:investigationId', async (c) => {
    const authority = await requireAuthority(c, 'investigations.manage', 'write')
    const investigations = requireInvestigationStore(deps.investigations)
    const key = idempotencyKey(c)
    const mutation = manageBody(await jsonObject(c))
    try {
      const result = await investigations.manage({
        workspaceId: authority.workspaceId,
        investigationId: c.req.param('investigationId'),
        actorId: authority.userId,
        idempotencyKey: key,
        mutation,
        at: now(),
      })
      return c.json<InvestigationMutationResponseDto>({
        investigation: investigationDto(result.view),
        replayed: result.replayed,
      })
    } catch (error) {
      investigationError(error)
    }
  })

  app.post('/workspaces/:workspaceId/investigations/:investigationId/timeline', async (c) => {
    const authority = await requireAuthority(c, 'investigations.contribute', 'write')
    const investigations = requireInvestigationStore(deps.investigations)
    const key = idempotencyKey(c)
    const mutation = timelineBody(await jsonObject(c))
    const investigationId = c.req.param('investigationId')

    try {
      if (mutation.type === 'note') {
        const result = await investigations.append({
          workspaceId: authority.workspaceId,
          investigationId,
          actorId: authority.userId,
          idempotencyKey: key,
          mutation,
          at: now(),
        })
        return c.json<InvestigationMutationResponseDto>(
          { investigation: investigationDto(result.view), replayed: result.replayed },
          201,
        )
      }

      const at = now()
      const period = normalizePeriodIdentity(mutation.period)
      const replayRequest: AppendInvestigationRequest = {
        type: 'signal',
        baseVersion: mutation.baseVersion,
        signalId: mutation.signalId,
        period,
      }
      const replay = await investigations.findAppendReplay({
        workspaceId: authority.workspaceId,
        investigationId,
        actorId: authority.userId,
        idempotencyKey: key,
        mutation: replayRequest,
      })
      if (replay)
        return c.json<InvestigationMutationResponseDto>(
          { investigation: investigationDto(replay), replayed: true },
          201,
        )

      const periods = validateNewSignalPeriod(period, at, authority.historyDays)
      const analysis = await analyzeWorkspace(authority.repo, { ...periods, now: at })
      const bundle = buildSignalEvidenceBundle(
        authority.workspaceId,
        analysis,
        at.toISOString(),
      )
      const matches = bundle.signals.filter((signal) => signal.id === mutation.signalId)
      if (matches.length !== 1)
        throw new HttpError(409, 'SIGNAL_NOT_AVAILABLE', 'errors.signalNotAvailable')
      const signal = matches[0]!
      const evidenceById = new Map(bundle.evidence.map((item) => [item.ref.id, item]))
      const seen = new Set<string>()
      const evidence: EvidenceItemDto[] = []
      for (const reference of signal.evidenceRefs) {
        if (seen.has(reference.id))
          throw new HttpError(503, 'SIGNAL_EVIDENCE_UNAVAILABLE', 'errors.investigationsUnavailable')
        seen.add(reference.id)
        const item = evidenceById.get(reference.id)
        if (!item)
          throw new HttpError(503, 'SIGNAL_EVIDENCE_UNAVAILABLE', 'errors.investigationsUnavailable')
        evidence.push(item)
      }

      const result = await investigations.append({
        workspaceId: authority.workspaceId,
        investigationId,
        actorId: authority.userId,
        idempotencyKey: key,
        mutation: {
          ...replayRequest,
          signalSnapshot: signal,
          evidenceSnapshots: evidence.map((item) => ({
            evidenceId: item.ref.id,
            snapshot: item,
          })),
        },
        at,
      })
      return c.json<InvestigationMutationResponseDto>(
        { investigation: investigationDto(result.view), replayed: result.replayed },
        201,
      )
    } catch (error) {
      investigationError(error)
    }
  })
}
