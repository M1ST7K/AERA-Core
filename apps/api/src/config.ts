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
  | { mode: 'production'; production: ProductionApiConfig; host: string; port: number }
  | {
      mode: 'local'
      corsOrigins: string[]
      credentialsKeyBase64?: string
      restEgress: EgressPolicy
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
      host,
      port,
    }
  }

  const missing = (name: string) => new ConfigError(`${name} is required in production`)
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
    },
    host,
    port,
  }
}
