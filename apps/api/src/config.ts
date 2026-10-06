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
      host: string
      port: number
    }
  | {
      mode: 'local'
      corsOrigins: string[]
      credentialsKeyBase64?: string
      restEgress: EgressPolicy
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

function isHttpsVerificationUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname !== '/'
    )
  } catch {
    return false
  }
}

/**
 * Production starts only with explicit core configuration. Email configuration is validated here
 * when present; bootstrap refuses a real (non-injected) production start when it is absent.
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

  if (environment !== 'production') {
    const key = env['AERA_CREDENTIALS_KEY']
    return {
      mode: 'local',
      corsOrigins: origins(env['AERA_API_CORS_ORIGINS'] ?? LOCAL_DESKTOP_ORIGINS.join(',')),
      ...(key ? { credentialsKeyBase64: key } : {}),
      restEgress,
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

  const emailProvider = env['AERA_EMAIL_PROVIDER']?.trim()
  const resendApiKey = env['AERA_RESEND_API_KEY']?.trim()
  const emailFrom = env['AERA_EMAIL_FROM']?.trim()
  const emailVerifyUrl = env['AERA_EMAIL_VERIFY_URL']?.trim()
  const hasAnyEmailConfig = Boolean(emailProvider || resendApiKey || emailFrom || emailVerifyUrl)
  let email: ProductionApiConfig['email']

  if (hasAnyEmailConfig) {
    if (!emailProvider) throw missing('AERA_EMAIL_PROVIDER')
    if (emailProvider !== 'resend')
      throw new ConfigError(`AERA_EMAIL_PROVIDER "${emailProvider}" is not supported`)
    if (!resendApiKey) throw missing('AERA_RESEND_API_KEY')
    if (!emailFrom) throw missing('AERA_EMAIL_FROM')
    if (!emailVerifyUrl) throw missing('AERA_EMAIL_VERIFY_URL')
    if (!isHttpsVerificationUrl(emailVerifyUrl))
      throw new ConfigError(
        'AERA_EMAIL_VERIFY_URL must be an HTTPS URL with a path and without credentials, query, or fragment',
      )
    email = {
      provider: emailProvider,
      apiKey: resendApiKey,
      from: emailFrom,
      verifyUrl: emailVerifyUrl,
    }
  }

  return {
    mode: 'production',
    production: {
      databaseUrl,
      credentialsKeyBase64,
      corsOrigins,
      auth: { provider, registrationOpen: registration === 'open' },
      ...(email ? { email } : {}),
      restEgress,
    },
    buildSha: commitSha,
    host,
    port,
  }
}
