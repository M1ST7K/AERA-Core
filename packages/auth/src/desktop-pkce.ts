import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { hashToken, normalizeEmail, type AuthService, type IssuedSession } from './service'
import type { AuthAuditEvent, AuthRequestContext } from './types'

export type DesktopAuthorizationCode = {
  id: string
  userId: string
  codeHash: string
  codeChallenge: string
  redirectUri: string
  createdAt: string
  expiresAt: string
  usedAt: string | null
}

export interface DesktopAuthorizationRepository {
  create(record: DesktopAuthorizationCode): Promise<void>
  consume(input: {
    codeHash: string
    codeChallenge: string
    redirectUri: string
    at: string
  }): Promise<{ userId: string } | null>
}

export class DesktopAuthorizationError extends Error {
  constructor(
    readonly code:
      | 'INVALID_REQUEST'
      | 'INVALID_CREDENTIALS'
      | 'AUTHORIZATION_CODE_INVALID',
  ) {
    super(code)
    this.name = 'DesktopAuthorizationError'
  }
}

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/
const STATE = /^[A-Za-z0-9._~-]{32,128}$/
const DEFAULT_CODE_TTL_MS = 2 * 60_000

export function validDesktopState(state: string): boolean {
  return STATE.test(state)
}

export function validateDesktopRedirectUri(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new DesktopAuthorizationError('INVALID_REQUEST')
  }
  const port = Number(url.port)
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    url.pathname !== '/callback' ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new DesktopAuthorizationError('INVALID_REQUEST')
  return url.toString()
}

export function validateDesktopAuthorizationRequest(input: {
  codeChallenge: string
  redirectUri: string
  state: string
}): { codeChallenge: string; redirectUri: string; state: string } {
  if (!CHALLENGE.test(input.codeChallenge) || !validDesktopState(input.state))
    throw new DesktopAuthorizationError('INVALID_REQUEST')
  return {
    codeChallenge: input.codeChallenge,
    redirectUri: validateDesktopRedirectUri(input.redirectUri),
    state: input.state,
  }
}

function challengeFor(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url')
}

function normalizedContext(input: AuthRequestContext): AuthRequestContext {
  return {
    client: input.client.slice(0, 64),
    deviceId: input.deviceId?.slice(0, 160),
    ipHash: input.ipHash ?? null,
    userAgent: input.userAgent?.slice(0, 512),
    requestId: input.requestId?.slice(0, 128),
  }
}

export class DesktopAuthorizationService {
  private readonly now: () => Date
  private readonly ttlMs: number

  constructor(
    private readonly auth: AuthService,
    private readonly repository: DesktopAuthorizationRepository,
    options: { now?: () => Date; codeTtlMs?: number } = {},
  ) {
    this.now = options.now ?? (() => new Date())
    this.ttlMs = options.codeTtlMs ?? DEFAULT_CODE_TTL_MS
  }

  validateStart(input: { codeChallenge: string; redirectUri: string; state: string }) {
    return validateDesktopAuthorizationRequest(input)
  }

  async authorizePassword(
    input: {
      email: string
      password: string
      codeChallenge: string
      redirectUri: string
      state: string
    },
    context: AuthRequestContext,
  ): Promise<{ code: string; state: string; redirectUri: string }> {
    const request = this.validateStart(input)
    const ctx = normalizedContext(context)
    const user = await this.auth.identity.authenticate({ email: input.email, password: input.password })
    const at = this.now()
    if (!user) {
      await this.audit({
        actorId: 'anonymous',
        action: 'DESKTOP_AUTHORIZATION_FAILED',
        targetType: 'email_hash',
        targetId: this.auth.hashIdentifier(normalizeEmail(input.email)),
        at: at.toISOString(),
        context: ctx,
      })
      throw new DesktopAuthorizationError('INVALID_CREDENTIALS')
    }

    const code = `dac_${randomBytes(32).toString('base64url')}`
    await this.repository.create({
      id: `dau_${randomUUID()}`,
      userId: user.id,
      codeHash: hashToken(code),
      codeChallenge: request.codeChallenge,
      redirectUri: request.redirectUri,
      createdAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + this.ttlMs).toISOString(),
      usedAt: null,
    })
    await this.audit({
      actorId: user.id,
      action: 'DESKTOP_AUTHORIZATION_GRANTED',
      targetType: 'user',
      targetId: user.id,
      at: at.toISOString(),
      context: ctx,
    })
    return { code, state: request.state, redirectUri: request.redirectUri }
  }

  async exchange(
    input: { code: string; codeVerifier: string; redirectUri: string },
    context: AuthRequestContext,
  ): Promise<IssuedSession> {
    if (!input.code.startsWith('dac_') || !VERIFIER.test(input.codeVerifier))
      throw new DesktopAuthorizationError('AUTHORIZATION_CODE_INVALID')
    const redirectUri = validateDesktopRedirectUri(input.redirectUri)
    const at = this.now()
    const consumed = await this.repository.consume({
      codeHash: hashToken(input.code),
      codeChallenge: challengeFor(input.codeVerifier),
      redirectUri,
      at: at.toISOString(),
    })
    if (!consumed) throw new DesktopAuthorizationError('AUTHORIZATION_CODE_INVALID')

    const ctx = normalizedContext(context)
    const session = await this.auth.issueSession(consumed.userId, ctx)
    await this.audit({
      actorId: consumed.userId,
      action: 'DESKTOP_AUTHORIZATION_EXCHANGED',
      targetType: 'session',
      targetId: session.sessionId,
      at: at.toISOString(),
      context: ctx,
    })
    return session
  }

  private async audit(input: {
    actorId: string
    action: string
    targetType: string
    targetId: string
    at: string
    context: AuthRequestContext
  }): Promise<void> {
    const event: AuthAuditEvent = {
      id: `aud_${randomUUID()}`,
      actorId: input.actorId,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId,
      at: input.at,
      ipHash: input.context.ipHash ?? null,
      requestId: input.context.requestId ?? null,
      details: {
        client: input.context.client,
        deviceId: input.context.deviceId ?? null,
        userAgent: input.context.userAgent ?? null,
      },
    }
    await this.auth.store.appendAuthAudit(event)
  }
}

/** Local/demo only. Production uses the PostgreSQL repository. */
export class MemoryDesktopAuthorizationRepository implements DesktopAuthorizationRepository {
  private readonly records = new Map<string, DesktopAuthorizationCode>()

  async create(record: DesktopAuthorizationCode): Promise<void> {
    this.records.set(record.codeHash, structuredClone(record))
  }

  async consume(input: {
    codeHash: string
    codeChallenge: string
    redirectUri: string
    at: string
  }): Promise<{ userId: string } | null> {
    const record = this.records.get(input.codeHash)
    if (
      !record ||
      record.usedAt !== null ||
      record.expiresAt <= input.at ||
      record.codeChallenge !== input.codeChallenge ||
      record.redirectUri !== input.redirectUri
    )
      return null
    record.usedAt = input.at
    return { userId: record.userId }
  }
}
