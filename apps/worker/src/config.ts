import { parseEgressAllowlist, type EgressPolicy } from '@aera/connector-rest'
import { isValidCredentialsKey } from '@aera/integration-runtime'
import type { ResendNotificationConfig } from '@aera/notifications'

export type Env = Readonly<Record<string, string | undefined>>

export type WorkerConfig = {
  mode: 'production' | 'local'
  buildSha: string | null
  databaseUrl?: string
  credentialsKeyBase64?: string
  restEgress: EgressPolicy
  syncIntervalMs: number
  port: number
  notificationEmail?: ResendNotificationConfig
}

const KNOWN_ENVIRONMENTS = ['production', 'local', 'development', 'test']
const GIT_SHA = /^[0-9a-f]{7,40}$/i

function buildSha(env: Env): string | null {
  const value = env['AERA_BUILD_SHA']?.trim()
  if (!value) return null
  if (!GIT_SHA.test(value)) throw new Error('AERA_BUILD_SHA must be a 7-40 character Git SHA')
  return value.toLowerCase()
}

/**
 * The worker decrypts provider credentials and calls provider APIs, so production refuses to
 * start without a database, a real 32-byte key and a well-formed egress policy.
 */
export function loadWorkerConfig(env: Env): WorkerConfig {
  const environment = env['AERA_ENV'] ?? 'local'
  if (!KNOWN_ENVIRONMENTS.includes(environment))
    throw new Error(`Unknown AERA_ENV "${environment}"; refusing to start with demo data`)
  const restEgress = parseEgressAllowlist(
    env['AERA_REST_EGRESS_ALLOWLIST'],
    env['AERA_REST_EGRESS_NAT64_PREFIXES'],
  )
  const commitSha = buildSha(env)
  const syncIntervalMs = Number(env['AERA_SYNC_INTERVAL_MS'] ?? 5 * 60_000)
  if (!Number.isInteger(syncIntervalMs) || syncIntervalMs < 30_000)
    throw new Error('AERA_SYNC_INTERVAL_MS must be an integer of at least 30000')
  const port = Number(env['AERA_WORKER_PORT'] ?? 8788)
  const key = env['AERA_CREDENTIALS_KEY']
  if (environment !== 'production')
    return {
      mode: 'local',
      buildSha: commitSha,
      restEgress,
      syncIntervalMs,
      port,
      ...(key ? { credentialsKeyBase64: key } : {}),
    }
  if (!commitSha) throw new Error('AERA_BUILD_SHA is required in production')
  const databaseUrl = env['DATABASE_URL']
  if (!databaseUrl) throw new Error('DATABASE_URL is required in production')
  if (!key) throw new Error('AERA_CREDENTIALS_KEY is required in production')
  if (!isValidCredentialsKey(key))
    throw new Error('AERA_CREDENTIALS_KEY must be 32 bytes, base64-encoded')
  const emailProvider = env['AERA_AUTH_EMAIL_PROVIDER']
  if (emailProvider !== 'resend')
    throw new Error('AERA_AUTH_EMAIL_PROVIDER=resend is required in production')
  const emailApiKey = env['AERA_RESEND_API_KEY']?.trim()
  if (!emailApiKey) throw new Error('AERA_RESEND_API_KEY is required in production')
  const emailFrom = env['AERA_AUTH_EMAIL_FROM']?.trim()
  if (!emailFrom) throw new Error('AERA_AUTH_EMAIL_FROM is required in production')
  const publicAppUrl = env['AERA_PUBLIC_APP_URL']?.trim()
  if (!publicAppUrl) throw new Error('AERA_PUBLIC_APP_URL is required in production')
  let parsedPublicAppUrl: URL
  try {
    parsedPublicAppUrl = new URL(publicAppUrl)
  } catch {
    throw new Error('AERA_PUBLIC_APP_URL must be an absolute HTTPS origin')
  }
  if (parsedPublicAppUrl.protocol !== 'https:' || parsedPublicAppUrl.origin !== publicAppUrl)
    throw new Error('AERA_PUBLIC_APP_URL must be an absolute HTTPS origin')
  return {
    mode: 'production',
    buildSha: commitSha,
    databaseUrl,
    credentialsKeyBase64: key,
    notificationEmail: {
      apiKey: emailApiKey,
      from: emailFrom,
      publicAppUrl,
    },
    restEgress,
    syncIntervalMs,
    port,
  }
}
