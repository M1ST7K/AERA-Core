/**
 * The refresh token is persisted only in the OS credential store (Windows Credential Manager)
 * through the Tauri shell. It never touches localStorage, sessionStorage or files. In a plain
 * browser (development) there is no secure store, so sessions end with the tab.
 */
export const hasSecureStore = (): boolean => '__TAURI_INTERNALS__' in window

export async function invokeNative<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (!hasSecureStore()) throw new Error('Native AERA shell is unavailable')
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(command, args)
}

export async function loadRefreshToken(): Promise<string | null> {
  if (!hasSecureStore()) return null
  return (await invokeNative<string | null>('session_load')) ?? null
}

export async function saveRefreshToken(token: string): Promise<void> {
  if (hasSecureStore()) await invokeNative('session_save', { token })
}

export async function clearRefreshToken(): Promise<void> {
  if (hasSecureStore()) await invokeNative('session_clear')
}
