import { parseEgressAllowlist, type EgressPolicy } from '@aera/connector-rest'
import { isValidCredentialsKey } from '@aera/integration-runtime'
import type { ProductionApiConfig } from './bootstrap'
import type { PhoneGatewayConfig } from './telegram-gateway'
import type { TelegramRuntimeConfig } from './telegram'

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
      telegram?: TelegramRuntimeConfig
      phoneGateway?: PhoneGatewayConfig
      buildSha: string | null
      host: string
      port: number
    }
  | {
      mode: 'local'
      corsOrigins: string[]
      credentialsKeyBase64?: string
      restEgress: EgressPolicy
      telegram?: TelegramRuntimeConfig
      phoneGateway?: PhoneGatewayConfig
      registrationLegalVersions?: NonNullable<ProductionApiConfig['registrationLegalVersions']>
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
const TELEGRAM_SECRET = /^[A-Za-z0-9_-]{16,256}$/
const TELEGRAM_USERNAME = /^[A-Za-z0-9_]{1,64}$/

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

function phoneGatewayConfig(env: Env): PhoneGatewayConfig | undefined {
  const accessToken = env['TELEGRAM_GATEWAY_ACCESS_TOKEN']?.trim()
  const rawSender = env['TELEGRAM_GATEWAY_SENDER_USERNAME']?.trim()
  if (!accessToken) {
    if (rawSender)
      throw new ConfigError(
        'TELEGRAM_GATEWAY_ACCESS_TOKEN is required with TELEGRAM_GATEWAY_SENDER_USERNAME',
      )
    return undefined
  }
  if (accessToken.length < 16 || accessToken.length > 512 || /\s/.test(accessToken))
    throw new ConfigError(
      'TELEGRAM_GATEWAY_ACCESS_TOKEN must be 16-512 characters without whitespace',
    )
  const senderUsername = rawSender?.replace(/^@/, '')
  if (senderUsername && !TELEGRAM_USERNAME.test(senderUsername))
    throw new ConfigError(
      'TELEGRAM_GATEWAY_SENDER_USERNAME must contain only letters, digits or underscores',
    )
  return {
    accessToken,
    ...(senderUsername ? { senderUsername } : {}),
  }
}

function registrationLegalVersions(
  env: Env,
): NonNullable<ProductionApiConfig['registrationLegalVersions']> | undefined {
  const termsVersion = env['AERA_REGISTRATION_TERMS_VERSION']?.trim()
  const privacyPolicyVersion = env['AERA_REGISTRATION_PRIVACY_POLICY_VERSION']?.trim()
  if (!termsVersion && !privacyPolicyVersion) return undefined
  if (!termsVersion || !privacyPolicyVersion)
    throw new ConfigError(
      'AERA_REGISTRATION_TERMS_VERSION and AERA_REGISTRATION_PRIVACY_POLICY_VERSION must be configured together',
    )
  if (termsVersion.length > 64 || privacyPolicyVersion.length > 64)
    throw new ConfigError('Registration legal versions must be at most 64 characters')
  return { termsVersion, privacyPolicyVersion }
}

function telegramConfig(env: Env, production: boolean): TelegramRuntimeConfig | undefined {
  const botToken = env['TELEGRAM_BOT_TOKEN']?.trim()
  if (!botToken) return undefined
  const publicBaseUrl = env['TELEGRAM_PUBLIC_BASE_URL']?.trim()
  if (!publicBaseUrl)
    throw new ConfigError('TELEGRAM_PUBLIC_BASE_URL is required with TELEGRAM_BOT_TOKEN')
  let url: URL
  try {
    url = new URL(publicBaseUrl)
  } catch {
    throw new ConfigError('TELEGRAM_PUBLIC_BASE_URL must be an absolute URL')
  }
  if ((production && url.protocol !== 'https:') || url.origin !== publicBaseUrl)
    throw new ConfigError('TELEGRAM_PUBLIC_BASE_URL must be an exact HTTPS origin in production')
  const webhookSecret = env['TELEGRAM_WEBHOOK_SECRET']?.trim()
  if (!webhookSecret || !TELEGRAM_SECRET.test(webhookSecret))
    throw new ConfigError(
      'TELEGRAM_WEBHOOK_SECRET must be 16-256 letters, digits, underscores or hyphens',
    )
  const adminUserIds = (env['TELEGRAM_ADMIN_IDS'] ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  if (!adminUserIds.every((value) => /^\d+$/.test(value)))
    throw new ConfigError('TELEGRAM_ADMIN_IDS must contain numeric Telegram user ids')
  const bootstrap = env['TELEGRAM_ADMIN_BOOTSTRAP_CODE']?.trim()
  if (bootstrap && bootstrap.length < 16)
    throw new ConfigError('TELEGRAM_ADMIN_BOOTSTRAP_CODE must be at least 16 characters')
  const updateMode = env['TELEGRAM_UPDATE_MODE']?.trim() || 'webhook'
  if (updateMode !== 'webhook' && updateMode !== 'polling')
    throw new ConfigError('TELEGRAM_UPDATE_MODE must be "webhook" or "polling"')
  return {
    botToken,
    updateMode,
    publicBaseUrl,
    webhookSecret,
    adminUserIds,
    ...(bootstrap ? { adminBootstrapCode: bootstrap } : {}),
  }
}

/** Production starts only with explicit core configuration and fails closed otherwise. */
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
  const telegram = telegramConfig(env, environment === 'production')
  const phoneGateway = phoneGatewayConfig(env)
  const legalVersions = registrationLegalVersions(env)

  if (environment !== 'production') {
    const key = env['AERA_CREDENTIALS_KEY']
    return {
      mode: 'local',
      corsOrigins: origins(env['AERA_API_CORS_ORIGINS'] ?? LOCAL_DESKTOP_ORIGINS.join(',')),
      ...(key ? { credentialsKeyBase64: key } : {}),
      restEgress,
      ...(telegram ? { telegram } : {}),
      ...(phoneGateway ? { phoneGateway } : {}),
      ...(legalVersions ? { registrationLegalVersions: legalVersions } : {}),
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
  if (registration === 'open' && phoneGateway && !legalVersions)
    throw new ConfigError(
      'AERA_REGISTRATION_TERMS_VERSION and AERA_REGISTRATION_PRIVACY_POLICY_VERSION are required when phone registration is open',
    )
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
      auth: {
        provider,
        registrationOpen: registration === 'open' && Boolean(email || phoneGateway),
      },
      ...(email ? { email } : {}),
      ...(legalVersions ? { registrationLegalVersions: legalVersions } : {}),
      restEgress,
    },
    ...(telegram ? { telegram } : {}),
    ...(phoneGateway ? { phoneGateway } : {}),
    buildSha: commitSha,
    host,
    port,
  }
}
