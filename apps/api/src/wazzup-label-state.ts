import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import { oauthPkceVerifier } from './oauth-generic'
import {
  wazzupLabelAuthorizeUrl,
  type WazzupLabelConfig,
} from './wazzup-label-oauth'

const LABEL_PROVIDER = 'wazzup-label'
const STATE_VERSION = 'wz1'
const STATE_TTL_MS = 10 * 60_000
const MAX_TOKEN_LENGTH = 1024
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/
const NONCE = /^[A-Za-z0-9_-]{43}$/
const BASE64URL = /^[A-Za-z0-9_-]+$/

export type WazzupLabelGrantState = Readonly<{
  v: 1
  p: typeof LABEL_PROVIDER
  w: string
  u: string
  n: string
  exp: number
}>

/** The existing Postgres workspace repository already consumes these atomically. */
export type WazzupLabelStateReplayStore = {
  consumeOAuthState(input: Readonly<{
    nonceHash: string
    userId: string
    provider: typeof LABEL_PROVIDER
    expiresAt: string
    consumedAt: string
  }>): Promise<boolean>
}

export class WazzupLabelStateError extends Error {
  constructor() {
    super('WAZZUP_LABEL_STATE_INVALID')
    this.name = 'WazzupLabelStateError'
  }
}

function fail(): never {
  throw new WazzupLabelStateError()
}

function secretKey(secret: string): Buffer {
  if (typeof secret !== 'string' || secret.length < 32 || secret.length > 4096)
    return fail()
  // Secret is the already deployed AERA_OAUTH_STATE_SECRET, never public.
  // Domain-separated encryption also keeps PKCE distinct from existing OAuth.
  return createHmac('sha256', secret)
    .update('AERA_WAZZUP_LABEL_STATE_AES_256_GCM_V1')
    .digest()
}

function same(a: string, b: string): boolean {
  const one = Buffer.from(a)
  const two = Buffer.from(b)
  return one.length === two.length && timingSafeEqual(one, two)
}

function isState(value: unknown): value is WazzupLabelGrantState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const state = value as Readonly<Record<string, unknown>>
  return Object.keys(state).length === 6 &&
    state['v'] === 1 &&
    state['p'] === LABEL_PROVIDER &&
    typeof state['w'] === 'string' && ID.test(state['w']) &&
    typeof state['u'] === 'string' && ID.test(state['u']) &&
    typeof state['n'] === 'string' && NONCE.test(state['n']) &&
    typeof state['exp'] === 'number' && Number.isSafeInteger(state['exp'])
}

/**
 * Authenticated owner starts a Wazzup Label grant: only opaque ciphertext
 * reaches provider/browser, never actor/workspace ID or the PKCE verifier.
 * PKCE is server-reproducible using the independent OAuth-specific HMAC.
 */
export function startWazzupLabelGrant(
  config: WazzupLabelConfig,
  oauthStateSecret: string,
  workspaceId: string,
  userId: string,
  now: Date,
): Readonly<{ authorizeUrl: string; state: string; nonce: string }> {
  if (!ID.test(workspaceId) || !ID.test(userId) || !Number.isFinite(now.getTime()))
    return fail()
  const key = secretKey(oauthStateSecret)
  const nonce = randomBytes(32).toString('base64url')
  const state: WazzupLabelGrantState = {
    v: 1,
    p: LABEL_PROVIDER,
    w: workspaceId,
    u: userId,
    n: nonce,
    exp: now.getTime() + STATE_TTL_MS,
  }
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(STATE_VERSION))
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(state), 'utf8'),
    cipher.final(),
  ])
  const signedState = [
    STATE_VERSION,
    iv.toString('base64url'),
    encrypted.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
  ].join('.')
  const verifier = oauthPkceVerifier(signedState, oauthStateSecret)
  return {
    authorizeUrl: wazzupLabelAuthorizeUrl(config, signedState, verifier),
    state: signedState,
    nonce,
  }
}

/** Validates before touching persistent replay records or an external API. */
export function verifyWazzupLabelGrant(
  stateToken: string,
  oauthStateSecret: string,
  expectedUserId: string,
  expectedNonce: string,
  now: Date,
): WazzupLabelGrantState {
  if (typeof stateToken !== 'string' ||
      stateToken.length > MAX_TOKEN_LENGTH ||
      typeof expectedNonce !== 'string' ||
      !NONCE.test(expectedNonce) ||
      !ID.test(expectedUserId) ||
      !Number.isFinite(now.getTime()))
    return fail()

  const parts = stateToken.split('.')
  if (parts.length !== 4 || parts[0] !== STATE_VERSION ||
      parts.slice(1).some((part) => !BASE64URL.test(part ?? '')))
    return fail()
  try {
    const iv = Buffer.from(parts[1]!, 'base64url')
    const encrypted = Buffer.from(parts[2]!, 'base64url')
    const tag = Buffer.from(parts[3]!, 'base64url')
    if (iv.length !== 12 || tag.length !== 16 || encrypted.length > 640)
      return fail()
    const decipher = createDecipheriv('aes-256-gcm', secretKey(oauthStateSecret), iv)
    decipher.setAAD(Buffer.from(STATE_VERSION))
    decipher.setAuthTag(tag)
    const json = Buffer.concat([decipher.update(encrypted), decipher.final()])
      .toString('utf8')
    const state: unknown = JSON.parse(json)
    if (!isState(state) ||
        state.exp <= now.getTime() ||
        state.exp > now.getTime() + STATE_TTL_MS ||
        !same(state.u, expectedUserId) ||
        !same(state.n, expectedNonce))
      return fail()
    return state
  } catch {
    return fail()
  }
}

/**
 * Must be invoked AFTER checking an active OWNER membership for state.w.
 * This existing workspace-scoped DB transaction rejects concurrent/replayed
 * callbacks across API replicas, and inserts only the SHA-256 nonce hash.
 */
export async function consumeWazzupLabelGrant(
  state: WazzupLabelGrantState,
  repo: WazzupLabelStateReplayStore,
  now: Date,
): Promise<void> {
  if (!Number.isFinite(now.getTime()) ||
      state.exp <= now.getTime() ||
      !isState(state))
    return fail()
  const consumed = await repo.consumeOAuthState({
    nonceHash: createHash('sha256').update(state.n).digest('hex'),
    userId: state.u,
    provider: LABEL_PROVIDER,
    expiresAt: new Date(state.exp).toISOString(),
    consumedAt: now.toISOString(),
  })
  if (!consumed) return fail()
}

/** Recompute verifier only on the server, after valid state and owner checks. */
export function wazzupLabelGrantPkceVerifier(
  stateToken: string,
  oauthStateSecret: string,
): string {
  // Do not return this from any route; only the token exchange sees it.
  secretKey(oauthStateSecret)
  return oauthPkceVerifier(stateToken, oauthStateSecret)
}
