import type { AuthService } from '@aera/auth'
import type { ApiErrorDto } from '@aera/contracts'
import type {
  GoogleAnalyticsDiscoveryDto,
  GoogleAnalyticsOAuthStatusDto,
} from '@aera/contracts/google-analytics'
import { workspaceRoleHasPermission } from '@aera/domain'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import type { Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'
import { verifyOAuthState, type OAuthRuntimeConfig } from './oauth'
import { RateLimiter } from './rate-limit'

const PROVIDER = 'google-analytics' as const
const NONCE = /^[A-Za-z0-9_-]{16,64}$/
const MAX_CALLBACKS = 1_000
const POLL_LIMIT_PER_MINUTE = 90

type CallbackRecord =
  | {
      kind: 'callback'
      workspaceId: string
      userId: string
      state: string
      code: string
      expiresAt: number
    }
  | {
      kind: 'processing'
      workspaceId: string
      userId: string
      state: string
      code: string
      expiresAt: number
    }
  | {
      kind: 'ready'
      workspaceId: string
      userId: string
      discovery: GoogleAnalyticsDiscoveryDto
      expiresAt: number
    }
  | {
      kind: 'error'
      workspaceId: string
      userId: string
      errorCode: string
      expiresAt: number
    }

export type GoogleAnalyticsOAuthTrace = {
  phase: 'callback' | 'poll' | 'discovery'
  outcome: 'accepted' | 'denied' | 'rate_limited' | 'ready' | 'error'
  workspaceId?: string
}

/**
 * Server-only bridge between the public HTTPS OAuth callback and an authenticated Desktop poll.
 * The authorization code never leaves the API process. Once exchanged, it is immediately
 * replaced by an idempotent safe terminal result so a lost polling response can be retried.
 */
export class PendingGoogleAnalyticsBrowserCallbacks {
  private readonly records = new Map<string, CallbackRecord>()

  private prune(now: Date) {
    const at = now.getTime()
    for (const [nonce, record] of this.records)
      if (record.expiresAt <= at) this.records.delete(nonce)
  }

  put(nonce: string, record: CallbackRecord, now: Date): boolean {
    this.prune(now)
    if (this.records.has(nonce) || this.records.size >= MAX_CALLBACKS) return false
    this.records.set(nonce, record)
    return true
  }

  get(nonce: string, now: Date): CallbackRecord | null {
    this.prune(now)
    return this.records.get(nonce) ?? null
  }

  replace(nonce: string, record: CallbackRecord, now: Date): boolean {
    this.prune(now)
    if (!this.records.has(nonce)) return false
    this.records.set(nonce, record)
    return true
  }
}

export type GoogleAnalyticsBrowserDeps = {
  auth: AuthService
  runtime: IntegrationRuntime
  oauth?: OAuthRuntimeConfig | undefined
  now?: () => Date
  /** Receives only coarse phases/outcomes; never code, state, nonce, tokens or user id. */
  trace?: (event: GoogleAnalyticsOAuthTrace) => void
}

async function assertWorkspaceAccess(
  deps: GoogleAnalyticsBrowserDeps,
  userId: string,
  workspaceId: string,
): Promise<void> {
  const membership = (await deps.runtime.store.listMemberships(userId)).find(
    (candidate) => candidate.workspaceId === workspaceId,
  )
  if (!membership || membership.status !== 'active')
    throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
  if (!workspaceRoleHasPermission(membership.role, 'integrations.manage'))
    throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
  const repo = await deps.runtime.store.forWorkspace(workspaceId)
  if ((await repo.getWorkspace()).status !== 'active')
    throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
}

const successHtml = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>AERA — Google Analytics</title></head><body style="font-family:system-ui,-apple-system,sans-serif;background:#0b0d10;color:#f5f7fa;display:grid;place-items:center;min-height:100vh;margin:0"><main style="max-width:560px;padding:32px;text-align:center"><h1>Доступ Google подтверждён</h1><p>Вернитесь в AERA и выберите ресурс Google Analytics. Это окно можно закрыть.</p></main></body></html>`
const errorHtml = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>AERA — Google Analytics</title></head><body style="font-family:system-ui,-apple-system,sans-serif;background:#0b0d10;color:#f5f7fa;display:grid;place-items:center;min-height:100vh;margin:0"><main style="max-width:560px;padding:32px;text-align:center"><h1>Подключение не завершено</h1><p>Вернитесь в AERA и повторите подключение.</p></main></body></html>`

/** Registers ADR-019 public callback + authenticated polling bridge. */
export function registerGoogleAnalyticsBrowserRoutes(
  app: Hono<Env>,
  deps: GoogleAnalyticsBrowserDeps,
) {
  const now = deps.now ?? (() => new Date())
  const callbacks = new PendingGoogleAnalyticsBrowserCallbacks()
  const pollLimiter = new RateLimiter(now, POLL_LIMIT_PER_MINUTE, 60_000)

  app.get('/oauth/callback/google-analytics', async (c) => {
    c.header('Cache-Control', 'no-store')
    c.header('Pragma', 'no-cache')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Robots-Tag', 'noindex, nofollow')

    if (!deps.oauth?.stateSecret || !deps.oauth.clients[PROVIDER]) return c.html(errorHtml, 503)
    const stateToken = c.req.query('state') ?? ''
    if (!stateToken || stateToken.length > 2_048) return c.html(errorHtml, 400)

    let state
    try {
      state = verifyOAuthState(stateToken, deps.oauth.stateSecret, now())
      if (state.p !== PROVIDER) throw new Error('wrong provider')
      await assertWorkspaceAccess(deps, state.u, state.w)
    } catch {
      return c.html(errorHtml, 400)
    }

    const providerError = c.req.query('error')
    const rawCode = c.req.query('code')
    const code = rawCode && rawCode.length <= 1_024 ? rawCode : null
    const errorCode = providerError ? 'OAUTH_PROVIDER_DENIED' : null
    if (!code && !errorCode) return c.html(errorHtml, 400)

    const base = {
      workspaceId: state.w,
      userId: state.u,
      expiresAt: state.exp,
    }
    const stored = callbacks.put(
      state.n,
      errorCode
        ? { kind: 'error', ...base, errorCode }
        : { kind: 'callback', ...base, state: stateToken, code: code! },
      now(),
    )
    if (!stored) return c.html(errorHtml, 409)
    deps.trace?.({
      phase: 'callback',
      outcome: errorCode ? 'denied' : 'accepted',
      workspaceId: state.w,
    })
    return c.html(errorCode ? errorHtml : successHtml, errorCode ? 400 : 200)
  })

  app.get('/workspaces/:workspaceId/sources/oauth/google-analytics/status/:nonce', async (c) => {
    const userId = (await deps.auth.resolveAccess(bearer(c.req.header('authorization')))).userId
    const workspaceId = c.req.param('workspaceId')
    const nonce = c.req.param('nonce')
    if (!NONCE.test(nonce))
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { nonce: 'INVALID' })
    if (!pollLimiter.allow(`${userId}:${workspaceId}:${nonce}`)) {
      deps.trace?.({ phase: 'poll', outcome: 'rate_limited', workspaceId })
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    }
    await assertWorkspaceAccess(deps, userId, workspaceId)

    const record = callbacks.get(nonce, now())
    if (!record) return c.json<GoogleAnalyticsOAuthStatusDto>({ status: 'pending' })
    if (record.userId !== userId || record.workspaceId !== workspaceId)
      throw new HttpError(404, 'OAUTH_CALLBACK_NOT_FOUND', 'errors.notFound')
    if (record.kind === 'ready')
      return c.json<GoogleAnalyticsOAuthStatusDto>({ status: 'ready', discovery: record.discovery })
    if (record.kind === 'error')
      return c.json<GoogleAnalyticsOAuthStatusDto>({ status: 'error', code: record.errorCode })
    if (record.kind === 'processing')
      return c.json<GoogleAnalyticsOAuthStatusDto>({ status: 'pending' })

    const processing: CallbackRecord = { ...record, kind: 'processing' }
    if (!callbacks.replace(nonce, processing, now()))
      return c.json<GoogleAnalyticsOAuthStatusDto>({ status: 'pending' })

    const authorization = c.req.header('authorization') ?? ''
    const client = c.req.header('x-aera-client')
    void (async () => {
      try {
        const response = await app.request('/v1/sources/oauth/google-analytics/discover', {
          method: 'POST',
          headers: {
            authorization,
            'content-type': 'application/json',
            ...(client ? { 'x-aera-client': client } : {}),
          },
          body: JSON.stringify({ code: record.code, state: record.state, nonce }),
        })
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as ApiErrorDto | null
          const errorCode = body?.error.code ?? 'GOOGLE_ANALYTICS_DISCOVERY_FAILED'
          const retryable =
            response.status === 401 ||
            response.status === 408 ||
            response.status === 429 ||
            response.status >= 500
          callbacks.replace(
            nonce,
            retryable
              ? { ...record, kind: 'callback' }
              : {
                  kind: 'error',
                  workspaceId,
                  userId,
                  errorCode,
                  expiresAt: record.expiresAt,
                },
            now(),
          )
          deps.trace?.({ phase: 'discovery', outcome: 'error', workspaceId })
          return
        }
        const discovery = (await response.json()) as GoogleAnalyticsDiscoveryDto
        callbacks.replace(
          nonce,
          {
            kind: 'ready',
            workspaceId,
            userId,
            discovery,
            expiresAt: Math.max(record.expiresAt, Date.parse(discovery.expiresAt) || 0),
          },
          now(),
        )
        deps.trace?.({ phase: 'discovery', outcome: 'ready', workspaceId })
      } catch {
        callbacks.replace(nonce, { ...record, kind: 'callback' }, now())
        deps.trace?.({ phase: 'discovery', outcome: 'error', workspaceId })
      }
    })()

    return c.json<GoogleAnalyticsOAuthStatusDto>({ status: 'pending' })
  })
}
