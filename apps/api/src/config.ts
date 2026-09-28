import { parseEgressAllowlist, type EgressPolicy } from '@aera/connector-rest'
import { isValidCredentialsKey } from '@aera/integration-runtime'
import type { ProductionApiConfig } from './bootstrap'

export const LOCAL_DESKTOP_ORIGINS = [
  'http://localhost:1420',
  'http://127.0.0.1:1420',
  'http://tauri.localhost',
  'https://tauri.localhost',
  'tauri://localhost',
]

export type Env = Readonly<Record<string, string | undefined>>

export type ApiConfig =
  | {
      mode: 'production'
      production: ProductionApiConfig
      buildSha: string | null
      telemetryToken?: string
      host: string
      port: number
    }
  | {
      mode: 'local'
      corsOrigins: string[]
      credentialsKeyBase64?: string
      restEgress: EgressPolicy
      hubSpotOAuth?: { clientId: string; clientSecret: string }
      yandexDirectOAuth?: { clientId: string; clientSecret: string }
      oauthRedirectUris: Readonly<Record<string, string>>
      buildSha: string | null
      telemetryToken?: string
      host: string
      port: number
    }

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

const KNOWN_ENVIRONMENTS = ['production', 'local', 'development', 'test']
const GIT_SHA = /^[0-9a-f]{7,40}$/i

function buildSha(env: Env): string | null {
  const value = env['AERA_BUILD_SHA']?.trim()
  if (!value) return null
  if (!GIT_SHA.test(value)) throw new ConfigError('AERA_BUILD_SHA must be a 7-40 character Git SHA')
  return value.toLowerCase()
}

function telemetryToken(env: Env): string | undefined {
  const value = env['AERA_TELEMETRY_TOKEN']?.trim()
  if (!value) return undefined
  if (value.length < 32 || value.length > 256 || /\s/.test(value))
    throw new ConfigError('AERA_TELEMETRY_TOKEN must be 32-256 non-whitespace characters')
  return value
}

function origins(raw: string): string[] {
  return raw
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)
}

function isOrigin(value: string): boolean {
  if (value === 'tauri://localhost') return true
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value
  } catch {
    return false
  }
}

function hubSpotOAuth(env: Env): { clientId: string; clientSecret: string } | undefined {
  const clientId = env['AERA_HUBSPOT_CLIENT_ID']?.trim()
  const clientSecret = env['AERA_HUBSPOT_CLIENT_SECRET']?.trim()
  if (!clientId && !clientSecret) return undefined
  if (!clientId || !clientSecret)
    throw new ConfigError(
      'AERA_HUBSPOT_CLIENT_ID and AERA_HUBSPOT_CLIENT_SECRET must be set together',
    )
  return { clientId, clientSecret }
}

function yandexDirectOAuth(env: Env): { clientId: string; clientSecret: string } | undefined {
  const clientId = env['AERA_YANDEX_DIRECT_CLIENT_ID']?.trim()
  const clientSecret = env['AERA_YANDEX_DIRECT_CLIENT_SECRET']?.trim()
  if (!clientId && !clientSecret) return undefined
  if (!clientId || !clientSecret)
    throw new ConfigError(
      'AERA_YANDEX_DIRECT_CLIENT_ID and AERA_YANDEX_DIRECT_CLIENT_SECRET must be set together',
    )
  return { clientId, clientSecret }
}

function oauthRedirectUri(env: Env, provider: string): string {
  const name = `AERA_${provider.toUpperCase()}_REDIRECT_URI`
  const value = env[name]?.trim()
  if (!value) throw new ConfigError(`${name} is required when ${provider} OAuth is configured`)
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new ConfigError(`${name} must be an absolute URL`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new ConfigError(`${name} must use http or https`)
  return value
}

/**
 * Production starts only with explicit configuration and fails closed otherwise: no default
 * origins, no generated encryption key, no implicit auth provider, no demo data.
 */
export function loadApiConfig(env: Env): ApiConfig {
  const environment = env['AERA_ENV'] ?? 'local'
  if (!KNOWN_ENVIRONMENTS.includes(environment))
    throw new ConfigError(`Unknown AERA_ENV "${environment}"; refusing to start with demo data`)
  const host = env['AERA_API_HOST'] ?? '127.0.0.1'
  const port = Number(env['AERA_API_PORT'] ?? 8787)
  const commitSha = buildSha(env)
  const telemetry = telemetryToken(env)
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new ConfigError('AERA_API_PORT must be a TCP port')
  let restEgress: EgressPolicy
  try {
    restEgress = parseEgressAllowlist(
      env['AERA_REST_EGRESS_ALLOWLIST'],
      env['AERA_REST_EGRESS_NAT64_PREFIXES'],
    )
  } catch (error) {
    throw new ConfigError((error as Error).message)
  }

  const hubSpot = hubSpotOAuth(env)
  const yandexDirect = yandexDirectOAuth(env)
  const hubSpotRedirectUri = hubSpot ? oauthRedirectUri(env, 'hubspot') : undefined
  const yandexDirectRedirectUri = yandexDirect ? oauthRedirectUri(env, 'yandex_direct') : undefined
  const oauthRedirectUris = {
    ...(hubSpotRedirectUri ? { hubspot: hubSpotRedirectUri } : {}),
    ...(yandexDirectRedirectUri ? { yandex_direct: yandexDirectRedirectUri } : {}),
  }
  if (
    environment === 'production' &&
    hubSpotRedirectUri &&
    !hubSpotRedirectUri.startsWith('https://')
  )
    throw new ConfigError('AERA_HUBSPOT_REDIRECT_URI must use https in production')
  if (
    environment === 'production' &&
    yandexDirectRedirectUri &&
    !yandexDirectRedirectUri.startsWith('https://')
  )
    throw new ConfigError('AERA_YANDEX_DIRECT_REDIRECT_URI must use https in production')
  if (environment !== 'production') {
    const key = env['AERA_CREDENTIALS_KEY']
    return {
      mode: 'local',
      corsOrigins: origins(env['AERA_API_CORS_ORIGINS'] ?? LOCAL_DESKTOP_ORIGINS.join(',')),
      ...(key ? { credentialsKeyBase64: key } : {}),
      restEgress,
      ...(hubSpot ? { hubSpotOAuth: hubSpot } : {}),
      ...(yandexDirect ? { yandexDirectOAuth: yandexDirect } : {}),
      oauthRedirectUris,
      buildSha: commitSha,
      ...(telemetry ? { telemetryToken: telemetry } : {}),
      host,
      port,
    }
  }

  const missing = (name: string) => new ConfigError(`${name} is required in production`)
  if (!commitSha) throw missing('AERA_BUILD_SHA')
  const databaseUrl = env['DATABASE_URL']
  if (!databaseUrl) throw missing('DATABASE_URL')
  const credentialsKeyBase64 = env['AERA_CREDENTIALS_KEY']
  if (!credentialsKeyBase64) throw missing('AERA_CREDENTIALS_KEY')
  if (!isValidCredentialsKey(credentialsKeyBase64))
    throw new ConfigError('AERA_CREDENTIALS_KEY must be 32 bytes, base64-encoded')
  const provider = env['AERA_AUTH_PROVIDER']
  if (!provider) throw missing('AERA_AUTH_PROVIDER')
  if (provider !== 'password')
    throw new ConfigError(`AERA_AUTH_PROVIDER "${provider}" is not supported`)
  const registration = env['AERA_AUTH_REGISTRATION']
  if (!registration) throw missing('AERA_AUTH_REGISTRATION')
  if (registration !== 'open' && registration !== 'closed')
    throw new ConfigError('AERA_AUTH_REGISTRATION must be "open" or "closed"')
  const rawOrigins = env['AERA_API_CORS_ORIGINS']
  if (!rawOrigins) throw missing('AERA_API_CORS_ORIGINS')
  const corsOrigins = origins(rawOrigins)
  if (corsOrigins.length === 0 || !corsOrigins.every(isOrigin))
    throw new ConfigError('AERA_API_CORS_ORIGINS must list exact origins')
  return {
    mode: 'production',
    production: {
      databaseUrl,
      credentialsKeyBase64,
      corsOrigins,
      auth: { provider, registrationOpen: registration === 'open' },
      restEgress,
      ...(hubSpot ? { hubSpotOAuth: hubSpot } : {}),
      ...(yandexDirect ? { yandexDirectOAuth: yandexDirect } : {}),
      oauthRedirectUris,
    },
    buildSha: commitSha,
    ...(telemetry ? { telemetryToken: telemetry } : {}),
    host,
    port,
  }
}
