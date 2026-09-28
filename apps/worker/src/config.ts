import { parseEgressAllowlist, type EgressPolicy } from '@aera/connector-rest'
import { isValidCredentialsKey } from '@aera/integration-runtime'

export type Env = Readonly<Record<string, string | undefined>>

export type WorkerConfig = {
  mode: 'production' | 'local'
  buildSha: string | null
  databaseUrl?: string
  credentialsKeyBase64?: string
  restEgress: EgressPolicy
  hubSpotOAuth?: { clientId: string; clientSecret: string }
  yandexDirectOAuth?: { clientId: string; clientSecret: string }
  syncIntervalMs: number
  telemetryToken?: string
  port: number
}

const KNOWN_ENVIRONMENTS = ['production', 'local', 'development', 'test']
const GIT_SHA = /^[0-9a-f]{7,40}$/i

function buildSha(env: Env): string | null {
  const value = env['AERA_BUILD_SHA']?.trim()
  if (!value) return null
  if (!GIT_SHA.test(value)) throw new Error('AERA_BUILD_SHA must be a 7-40 character Git SHA')
  return value.toLowerCase()
}

function telemetryToken(env: Env): string | undefined {
  const value = env['AERA_TELEMETRY_TOKEN']?.trim()
  if (!value) return undefined
  if (value.length < 32 || value.length > 256 || /\s/.test(value))
    throw new Error('AERA_TELEMETRY_TOKEN must be 32-256 non-whitespace characters')
  return value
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
  const telemetry = telemetryToken(env)
  const clientId = env['AERA_HUBSPOT_CLIENT_ID']?.trim()
  const clientSecret = env['AERA_HUBSPOT_CLIENT_SECRET']?.trim()
  if ((clientId && !clientSecret) || (!clientId && clientSecret))
    throw new Error('AERA_HUBSPOT_CLIENT_ID and AERA_HUBSPOT_CLIENT_SECRET must be set together')
  const hubSpotOAuth = clientId && clientSecret ? { clientId, clientSecret } : undefined
  const yandexClientId = env['AERA_YANDEX_DIRECT_CLIENT_ID']?.trim()
  const yandexClientSecret = env['AERA_YANDEX_DIRECT_CLIENT_SECRET']?.trim()
  if ((yandexClientId && !yandexClientSecret) || (!yandexClientId && yandexClientSecret))
    throw new Error(
      'AERA_YANDEX_DIRECT_CLIENT_ID and AERA_YANDEX_DIRECT_CLIENT_SECRET must be set together',
    )
  const yandexDirectOAuth =
    yandexClientId && yandexClientSecret
      ? { clientId: yandexClientId, clientSecret: yandexClientSecret }
      : undefined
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
      ...(hubSpotOAuth ? { hubSpotOAuth } : {}),
      ...(yandexDirectOAuth ? { yandexDirectOAuth } : {}),
      syncIntervalMs,
      ...(telemetry ? { telemetryToken: telemetry } : {}),
      port,
      ...(key ? { credentialsKeyBase64: key } : {}),
    }
  if (!commitSha) throw new Error('AERA_BUILD_SHA is required in production')
  const databaseUrl = env['DATABASE_URL']
  if (!databaseUrl) throw new Error('DATABASE_URL is required in production')
  if (!key) throw new Error('AERA_CREDENTIALS_KEY is required in production')
  if (!isValidCredentialsKey(key))
    throw new Error('AERA_CREDENTIALS_KEY must be 32 bytes, base64-encoded')
  return {
    mode: 'production',
    buildSha: commitSha,
    databaseUrl,
    credentialsKeyBase64: key,
    restEgress,
    ...(hubSpotOAuth ? { hubSpotOAuth } : {}),
    ...(yandexDirectOAuth ? { yandexDirectOAuth } : {}),
    syncIntervalMs,
    ...(telemetry ? { telemetryToken: telemetry } : {}),
    port,
  }
}
