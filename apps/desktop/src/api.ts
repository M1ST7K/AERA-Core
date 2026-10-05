import { ApiError, createApiClient } from '@aera/api-client'
import type { AuthSessionDto, UserDto } from '@aera/contracts'
import {
  clearRefreshToken,
  hasSecureStore,
  invokeNative,
  loadRefreshToken,
  saveRefreshToken,
} from './secure-store'

const configuredApiUrl = import.meta.env.VITE_AERA_API_URL
const officialRelease = import.meta.env.VITE_AERA_RELEASE === '1'

function resolveApiUrl(): string {
  const raw = configuredApiUrl ?? 'http://127.0.0.1:8787/v1'
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('VITE_AERA_API_URL must be an absolute URL')
  }
  if (officialRelease) {
    const localHosts = new Set(['localhost', '127.0.0.1', '::1'])
    if (!configuredApiUrl || url.protocol !== 'https:' || localHosts.has(url.hostname))
      throw new Error('Official AERA releases require an explicit non-local HTTPS API URL')
  }
  return raw.replace(/\/$/, '')
}

export const API_URL: string = resolveApiUrl()
export const APP_CLIENT = `desktop/${import.meta.env.VITE_AERA_VERSION ?? '0.1.0'}`

const DEVICE_ID_STORAGE_KEY = 'aera.device-id.v1'

function resolveDeviceId(): string {
  const fresh = `desktop_${crypto.randomUUID()}`
  try {
    const stored = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY)
    if (stored && /^desktop_[A-Za-z0-9-]{20,160}$/.test(stored)) return stored
    window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, fresh)
  } catch {
    // A device id is non-secret metadata. If storage is unavailable, use an ephemeral id.
  }
  return fresh
}

export const DEVICE_ID = resolveDeviceId()

export type SignedOutReason = 'expired' | 'revoked' | 'logged_out' | 'unavailable'

export type SessionState =
  | { status: 'restoring' }
  | { status: 'signed_out'; reason: SignedOutReason | null }
  | { status: 'verification_required'; user: UserDto }
  | { status: 'signed_in'; user: UserDto }

/** Access token: memory only. Refresh token: memory + OS credential store (see secure-store). */
let accessToken: string | null = null
let refreshToken: string | null = null
let state: SessionState = { status: 'restoring' }
const listeners = new Set<() => void>()
let refreshing: Promise<boolean> | null = null

function setState(next: SessionState) {
  state = next
  for (const listener of listeners) listener()
}

export function subscribeSession(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const getSessionState = (): SessionState => state

/** Update only the local projection after the server has accepted a profile mutation. */
export function updateSessionUser(user: UserDto): void {
  if (state.status === 'signed_in') setState({ status: 'signed_in', user })
  else if (state.status === 'verification_required')
    setState({ status: 'verification_required', user })
}

async function adopt(session: AuthSessionDto): Promise<void> {
  // Fail closed: a native Desktop session is not made usable in memory until its rotating
  // refresh token has been durably accepted by the OS credential store. Otherwise a keychain
  // failure could leave the UI signed out while authenticated requests still carry an access token.
  await saveRefreshToken(session.refreshToken)
  accessToken = session.accessToken
  refreshToken = session.refreshToken
  setState({
    status: session.emailVerificationRequired ? 'verification_required' : 'signed_in',
    user: session.user,
  })
}

async function signOut(reason: SignedOutReason | null): Promise<void> {
  accessToken = null
  refreshToken = null
  await clearRefreshToken().catch(() => undefined)
  setState({ status: 'signed_out', reason })
}

const reasonFor = (error: unknown): SignedOutReason =>
  error instanceof ApiError
    ? error.code === 'SESSION_REVOKED' || error.code === 'REFRESH_TOKEN_REUSED'
      ? 'revoked'
      : 'expired'
    : 'unavailable'

/** One refresh at a time: concurrent 401s wait for the same rotation. */
function refreshSession(): Promise<boolean> {
  refreshing ??= (async () => {
    const token = refreshToken
    if (!token) return false
    try {
      await adopt(await api.refresh(token))
      return true
    } catch (error) {
      await signOut(reasonFor(error))
      return false
    } finally {
      refreshing = null
    }
  })()
  return refreshing
}

export const api = createApiClient({
  baseUrl: API_URL,
  client: APP_CLIENT,
  deviceId: DEVICE_ID,
  getToken: () => accessToken,
  onUnauthorized: async (error) => {
    if (error.code === 'ACCESS_TOKEN_EXPIRED') return refreshSession()
    await signOut(reasonFor(error))
    return false
  },
})

let restoring: Promise<void> | null = null

/**
 * App start: restore the session from the OS credential store, if one was kept. Idempotent
 * while in flight, because presenting one refresh token twice would look like a replay.
 */
export function restoreSession(): Promise<void> {
  if (state.status === 'signed_in' || state.status === 'verification_required')
    return Promise.resolve()
  restoring ??= doRestore().finally(() => {
    restoring = null
  })
  return restoring
}

async function doRestore(): Promise<void> {
  const stored = await loadRefreshToken().catch(() => null)
  if (!stored) {
    setState({ status: 'signed_out', reason: null })
    return
  }
  refreshToken = stored
  try {
    await adopt(await api.refresh(stored))
  } catch (error) {
    if (error instanceof ApiError) await signOut(reasonFor(error))
    else {
      // Server unreachable: keep the stored token for the next attempt.
      refreshToken = null
      accessToken = null
      setState({ status: 'signed_out', reason: 'unavailable' })
    }
  }
}

function randomBase64Url(bytes: number): string {
  const value = crypto.getRandomValues(new Uint8Array(bytes))
  let binary = ''
  for (const byte of value) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  let binary = ''
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

type CallbackRegistration = { id: string; redirectUri: string }

/**
 * Native Desktop sign-in. The password is entered only in the system browser. The WebView keeps
 * the PKCE verifier in memory and receives only a one-time authorization code over loopback.
 */
export async function loginWithBrowser(): Promise<void> {
  if (!hasSecureStore()) throw new Error('Browser PKCE login is available only in AERA Desktop')

  const verifier = randomBase64Url(32)
  const challenge = await pkceChallenge(verifier)
  const state = randomBase64Url(32)
  const callback = await invokeNative<CallbackRegistration>('auth_callback_prepare', {
    expectedState: state,
  })

  const authorizationUrl = new URL(`${API_URL}/auth/desktop/authorize`)
  authorizationUrl.searchParams.set('code_challenge', challenge)
  authorizationUrl.searchParams.set('redirect_uri', callback.redirectUri)
  authorizationUrl.searchParams.set('state', state)

  try {
    await invokeNative('open_external_url', { url: authorizationUrl.toString() })
    const code = await invokeNative<string>('auth_callback_wait', { id: callback.id })
    const response = await fetch(`${API_URL}/auth/desktop/exchange`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aera-client': APP_CLIENT,
        'x-aera-device-id': DEVICE_ID,
      },
      body: JSON.stringify({ code, codeVerifier: verifier, redirectUri: callback.redirectUri }),
    })
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as
        | { error?: { code?: string } }
        | null
      throw new Error(body?.error?.code ?? `DESKTOP_AUTH_EXCHANGE_${response.status}`)
    }
    await adopt((await response.json()) as AuthSessionDto)
  } catch (error) {
    await invokeNative('auth_callback_cancel', { id: callback.id }).catch(() => undefined)
    throw error
  }
}

/** Plain-browser development compatibility only; native Desktop uses loginWithBrowser(). */
export async function login(email: string, password: string): Promise<void> {
  await adopt(await api.login({ email, password }))
}

export async function register(email: string, password: string, displayName: string) {
  await adopt(await api.register({ email, password, displayName }))
}

export async function openDemo(): Promise<void> {
  await adopt(await api.demoSession())
}

export async function resendEmailVerification(): Promise<void> {
  await api.resendEmailVerification()
}

export async function requestPasswordReset(email: string): Promise<void> {
  await api.requestPasswordReset({ email })
}

export async function checkEmailVerification(): Promise<boolean> {
  const me = await api.me()
  if (!me.user.emailVerifiedAt) return false
  setState({ status: 'signed_in', user: me.user })
  return true
}

export async function logout(): Promise<void> {
  await api.logout(refreshToken).catch(() => undefined)
  await signOut('logged_out')
}

export async function disableAccount(): Promise<void> {
  await api.disableAccount()
  await signOut('logged_out')
}
