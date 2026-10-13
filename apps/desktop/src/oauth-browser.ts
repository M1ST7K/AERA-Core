import { invoke } from '@tauri-apps/api/core'

const GOOGLE_OAUTH_ORIGIN = 'https://accounts.google.com'
const GOOGLE_OAUTH_PATH = '/o/oauth2/v2/auth'

export type OAuthBrowserErrorCode =
  | 'OAUTH_URL_NOT_ALLOWED'
  | 'OAUTH_BROWSER_BLOCKED'
  | 'OAUTH_BROWSER_OPEN_FAILED'

export class OAuthBrowserError extends Error {
  constructor(readonly code: OAuthBrowserErrorCode, options?: ErrorOptions) {
    super(code, options)
    this.name = 'OAuthBrowserError'
  }
}

export function isAllowedOAuthUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      url.origin === GOOGLE_OAUTH_ORIGIN &&
      url.pathname === GOOGLE_OAUTH_PATH &&
      !url.username &&
      !url.password
    )
  } catch {
    return false
  }
}

/** Opens only the Google OAuth consent URL returned by the AERA API. */
export async function openOAuthUrl(url: string): Promise<void> {
  if (!isAllowedOAuthUrl(url)) throw new OAuthBrowserError('OAUTH_URL_NOT_ALLOWED')
  const runtime = globalThis as typeof globalThis & {
    __TAURI_INTERNALS__?: unknown
    open?: Window['open']
  }
  if (!runtime.__TAURI_INTERNALS__) {
    const opened = runtime.open?.(url, '_blank', 'noopener,noreferrer') ?? null
    if (!opened) throw new OAuthBrowserError('OAUTH_BROWSER_BLOCKED')
    return
  }
  try {
    await invoke('open_oauth_url', { url })
  } catch (error) {
    throw new OAuthBrowserError('OAUTH_BROWSER_OPEN_FAILED', { cause: error })
  }
}
