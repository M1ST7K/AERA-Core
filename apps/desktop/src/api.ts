import { createApiClient } from '@aera/api-client'

export const API_URL: string = import.meta.env.VITE_AERA_API_URL ?? 'http://localhost:8787/v1'

/**
 * The session token lives in memory only — never in localStorage (blueprint §58). Production
 * builds persist the refresh credential in the Windows Credential Manager via the shell.
 */
let token: string | null = null

export const api = createApiClient({ baseUrl: API_URL, getToken: () => token })

export async function ensureSession(): Promise<void> {
  if (token) return
  const session = await api.demoSession()
  token = session.accessToken
}

export function clearSession(): void {
  token = null
}
