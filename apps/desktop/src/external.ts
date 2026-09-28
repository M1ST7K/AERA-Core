import { invoke } from '@tauri-apps/api/core'

function hasTauriRuntime(): boolean {
  return '__TAURI_INTERNALS__' in window
}

/**
 * Opens only OAuth URLs approved by the native shell. The Rust command performs its own
 * allowlist validation; this browser fallback exists for Vite-only development.
 */
export async function openOAuthUrl(url: string): Promise<void> {
  const parsed = new URL(url)
  const approved =
    parsed.protocol === 'https:' &&
    ((parsed.hostname === 'app.hubspot.com' && parsed.pathname === '/oauth/authorize') ||
      (parsed.hostname === 'oauth.yandex.com' && parsed.pathname === '/authorize'))
  if (!approved) throw new Error('Unapproved OAuth destination')

  if (hasTauriRuntime()) {
    await invoke('open_external_url', { url })
    return
  }

  const opened = window.open(url, '_blank', 'noopener,noreferrer')
  if (!opened) throw new Error('Browser blocked the OAuth window')
}
