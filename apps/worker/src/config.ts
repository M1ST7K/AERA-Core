import { parseEgressAllowlist, type EgressPolicy } from '@aera/connector-rest'
import { isValidCredentialsKey } from '@aera/integration-runtime'

export type Env = Readonly<Record<string, string | undefined>>

export type WorkerConfig = {
  mode: 'production' | 'local'
  databaseUrl?: string
  credentialsKeyBase64?: string
  restEgress: EgressPolicy
  syncIntervalMs: number
  port: number
}

const KNOWN_ENVIRONMENTS = ['production', 'local', 'development', 'test']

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
  const syncIntervalMs = Number(env['AERA_SYNC_INTERVAL_MS'] ?? 5 * 60_000)
  if (!Number.isInteger(syncIntervalMs) || syncIntervalMs < 30_000)
    throw new Error('AERA_SYNC_INTERVAL_MS must be an integer of at least 30000')
  const port = Number(env['AERA_WORKER_PORT'] ?? 8788)
  const key = env['AERA_CREDENTIALS_KEY']
  if (environment !== 'production')
    return {
      mode: 'local',
      restEgress,
      syncIntervalMs,
      port,
      ...(key ? { credentialsKeyBase64: key } : {}),
    }
  const databaseUrl = env['DATABASE_URL']
  if (!databaseUrl) throw new Error('DATABASE_URL is required in production')
  if (!key) throw new Error('AERA_CREDENTIALS_KEY is required in production')
  if (!isValidCredentialsKey(key))
    throw new Error('AERA_CREDENTIALS_KEY must be 32 bytes, base64-encoded')
  return {
    mode: 'production',
    databaseUrl,
    credentialsKeyBase64: key,
    restEgress,
    syncIntervalMs,
    port,
  }
}
