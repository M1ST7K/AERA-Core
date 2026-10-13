import { invoke } from '@tauri-apps/api/core'

const GOOGLE_OAUTH_ORIGIN = 'https://accounts.google.com'
const GOOGLE_OAUTH_PATH = '/o/oauth2/v2/auth'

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
  if (!isAllowedOAuthUrl(url)) throw new Error('OAUTH_URL_NOT_ALLOWED')
  const tauri = window as Window & { __TAURI_INTERNALS__?: unknown }
  if (!tauri.__TAURI_INTERNALS__) {
    // With `noopener`, browsers are allowed to return `null` even when the new tab opened.
    // Do not infer popup blocking from the return value; the OAuth status poll is authoritative.
    window.open(url, '_blank', 'noopener,noreferrer')
    return
  }
  await invoke('open_oauth_url', { url })
}
