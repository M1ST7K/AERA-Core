import { parseEgressAllowlist, type EgressPolicy } from '@aera/connector-rest'
import type { AppConfigDto } from '@aera/contracts/app-config'
import { isValidCredentialsKey } from '@aera/integration-runtime'
import { appConfigFromEnv } from './app-config-settings'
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
      appConfig: AppConfigDto
      buildSha: string | null
      host: string
      port: number
    }
  | {
      mode: 'local'
      corsOrigins: string[]
      credentialsKeyBase64?: string
      restEgress: EgressPolicy
      appConfig: AppConfigDto
      buildSha: string | null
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
  let appConfig: AppConfigDto
  try {
    appConfig = appConfigFromEnv(env)
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : 'Invalid Desktop app config')
  }

  if (environment !== 'production') {
    const key = env['AERA_CREDENTIALS_KEY']
    return {
      mode: 'local',
      corsOrigins: origins(env['AERA_API_CORS_ORIGINS'] ?? LOCAL_DESKTOP_ORIGINS.join(',')),
      ...(key ? { credentialsKeyBase64: key } : {}),
      restEgress,
      appConfig,
      buildSha: commitSha,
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
  const securityHashKeyBase64 = env['AERA_SECURITY_HASH_KEY']
  if (!securityHashKeyBase64) throw missing('AERA_SECURITY_HASH_KEY')
  if (!isValidCredentialsKey(securityHashKeyBase64))
    throw new ConfigError('AERA_SECURITY_HASH_KEY must be 32 bytes, base64-encoded')
  if (securityHashKeyBase64 === credentialsKeyBase64)
    throw new ConfigError('AERA_SECURITY_HASH_KEY must be independent from AERA_CREDENTIALS_KEY')
  const webProxyKeyBase64 = env['AERA_WEB_PROXY_KEY']
  if (!webProxyKeyBase64) throw missing('AERA_WEB_PROXY_KEY')
  if (!isValidCredentialsKey(webProxyKeyBase64))
    throw new ConfigError('AERA_WEB_PROXY_KEY must be 32 bytes, base64-encoded')
  if (webProxyKeyBase64 === credentialsKeyBase64 || webProxyKeyBase64 === securityHashKeyBase64)
    throw new ConfigError('AERA_WEB_PROXY_KEY must be independent from other AERA security keys')
  const provider = env['AERA_AUTH_PROVIDER']
  if (!provider) throw missing('AERA_AUTH_PROVIDER')
  if (provider !== 'password')
    throw new ConfigError(`AERA_AUTH_PROVIDER "${provider}" is not supported`)
  const registration = env['AERA_AUTH_REGISTRATION']
  if (!registration) throw missing('AERA_AUTH_REGISTRATION')
  if (registration !== 'open' && registration !== 'closed')
    throw new ConfigError('AERA_AUTH_REGISTRATION must be "open" or "closed"')
  const emailProvider = env['AERA_AUTH_EMAIL_PROVIDER']
  if (!emailProvider) throw missing('AERA_AUTH_EMAIL_PROVIDER')
  if (emailProvider !== 'resend')
    throw new ConfigError(`AERA_AUTH_EMAIL_PROVIDER "${emailProvider}" is not supported`)
  const emailApiKey = env['AERA_RESEND_API_KEY']
  if (!emailApiKey) throw missing('AERA_RESEND_API_KEY')
  const emailFrom = env['AERA_AUTH_EMAIL_FROM']?.trim()
  if (!emailFrom) throw missing('AERA_AUTH_EMAIL_FROM')
  const publicAppUrl = env['AERA_PUBLIC_APP_URL']?.trim()
  if (!publicAppUrl) throw missing('AERA_PUBLIC_APP_URL')
  let parsedPublicAppUrl: URL
  try {
    parsedPublicAppUrl = new URL(publicAppUrl)
  } catch {
    throw new ConfigError('AERA_PUBLIC_APP_URL must be an absolute HTTPS origin')
  }
  if (parsedPublicAppUrl.protocol !== 'https:' || parsedPublicAppUrl.origin !== publicAppUrl)
    throw new ConfigError('AERA_PUBLIC_APP_URL must be an absolute HTTPS origin')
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
      securityHashKeyBase64,
      webProxyKeyBase64,
      billingResultUrl: `${publicAppUrl}/billing/result`,
      corsOrigins,
      auth: {
        provider,
        registrationOpen: registration === 'open',
        email: {
          apiKey: emailApiKey,
          from: emailFrom,
          publicAppUrl,
        },
      },
      restEgress,
    },
    appConfig,
    buildSha: commitSha,
    host,
    port,
  }
}
