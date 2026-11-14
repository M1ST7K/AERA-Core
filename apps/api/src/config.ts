import { parseEgressAllowlist, type EgressPolicy } from '@aera/connector-rest'
import { isValidCredentialsKey, oauthClientsFromEnv } from '@aera/integration-runtime'
import type { ProductionApiConfig } from './bootstrap'
import { parseBitrixPortal, type OAuthRuntimeConfig } from './oauth'
import { wazzupLabelConfigFromEnv } from './wazzup-label-oauth'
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
      oauth?: OAuthRuntimeConfig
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
      oauth?: OAuthRuntimeConfig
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
const SMTP_HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/
const GOOGLE_ANALYTICS_CALLBACK_PATH = '/v1/oauth/callback/google-analytics'
const WOOCOMMERCE_KEYS_PATH = '/v1/sources/oauth/woocommerce/keys'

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
  const cabinetUrl = env['TELEGRAM_CABINET_URL']?.trim()
  if (cabinetUrl) {
    let cabinet: URL
    try {
      cabinet = new URL(cabinetUrl)
    } catch {
      throw new ConfigError('TELEGRAM_CABINET_URL must be an absolute URL')
    }
    if ((production && cabinet.protocol !== 'https:') || cabinet.origin !== cabinetUrl)
      throw new ConfigError('TELEGRAM_CABINET_URL must be an exact HTTPS origin in production')
  }
  const updateMode = env['TELEGRAM_UPDATE_MODE']?.trim() || 'webhook'
  if (updateMode !== 'webhook' && updateMode !== 'polling')
    throw new ConfigError('TELEGRAM_UPDATE_MODE must be "webhook" or "polling"')
  return {
    botToken,
    updateMode,
    publicBaseUrl,
    webhookSecret,
    adminUserIds,
    ...(cabinetUrl ? { cabinetUrl } : {}),
    ...(bootstrap ? { adminBootstrapCode: bootstrap } : {}),
  }
}

/**
 * OAuth consent connect (ADR-017). Every variable is optional: without an application's three
 * variables that provider reports `configured: false`. Any configured provider requires the
 * state signing secret.
 */
function oauthConfig(env: Env, production: boolean): OAuthRuntimeConfig | undefined {
  let clients: OAuthRuntimeConfig['clients']
  try {
    clients = oauthClientsFromEnv(env, { production })
  } catch (error) {
    throw new ConfigError((error as Error).message)
  }
  const googleAnalytics = clients['google-analytics']
  if (googleAnalytics) {
    const redirectUrl = new URL(googleAnalytics.redirectUri)
    if (redirectUrl.pathname !== GOOGLE_ANALYTICS_CALLBACK_PATH || redirectUrl.search)
      throw new ConfigError(
        `GOOGLE_ANALYTICS_REDIRECT_URI must use ${GOOGLE_ANALYTICS_CALLBACK_PATH} without query`,
      )
  }
  const woocommerce = wooCommerceConfig(env)
  let wazzupLabel: OAuthRuntimeConfig['wazzupLabel']
  try {
    // A Label grant is partner Basic + PKCE, NEVER a generic client-secret OAuth pair.
    // This only stages server-side credentials. The user-visible connect plan remains
    // disabled until a tenant-bound grant, vault persistence and first read exist.
    wazzupLabel = wazzupLabelConfigFromEnv(env)
  } catch {
    throw new ConfigError('WAZZUP_LABEL_* partner configuration is incomplete or invalid')
  }
  const sandboxPortal = env['BITRIX24_TEST_PORTAL']?.trim() ?? ''
  const sandboxWorkspaceId = env['BITRIX24_TEST_WORKSPACE_ID']?.trim() ?? ''
  if (Boolean(sandboxPortal) !== Boolean(sandboxWorkspaceId))
    throw new ConfigError('BITRIX24_TEST_PORTAL and BITRIX24_TEST_WORKSPACE_ID must be set together')
  if (sandboxPortal && (parseBitrixPortal(sandboxPortal) !== sandboxPortal ||
      !/^(?:ws_)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sandboxWorkspaceId) ||
      !clients.bitrix24))
    throw new ConfigError('Bitrix24 sandbox requires a configured client, valid portal and ws_-prefixed workspace UUID')
  if (Object.keys(clients).length === 0 && !woocommerce && !wazzupLabel) return undefined
  const stateSecret = env['AERA_OAUTH_STATE_SECRET']?.trim() ?? ''
  if (stateSecret.length < 32)
    throw new ConfigError('AERA_OAUTH_STATE_SECRET must be at least 32 characters')
  return {
    stateSecret,
    clients,
    ...(wazzupLabel ? { wazzupLabel } : {}),
    ...(woocommerce ? { woocommerce } : {}),
    ...(sandboxPortal ? { bitrix24Sandbox: { portal: sandboxPortal, workspaceId: sandboxWorkspaceId } } : {}),
  }
}

/**
 * WooCommerce one-click key: both URLs or neither. The store posts the key to the callback
 * (this API, HTTPS as WooCommerce requires) and returns the browser to the website callback.
 */
function wooCommerceConfig(env: Env): OAuthRuntimeConfig['woocommerce'] {
  const callbackUrl = env['WOOCOMMERCE_CALLBACK_URL']?.trim() ?? ''
  const returnUrl = env['WOOCOMMERCE_RETURN_URL']?.trim() ?? ''
  if (!callbackUrl && !returnUrl) return undefined
  const parse = (name: string, value: string, path?: string) => {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      throw new ConfigError(`${name} must be an https URL`)
    }
    if (url.protocol !== 'https:' || url.search || url.hash || url.username || url.password)
      throw new ConfigError(`${name} must be an https URL without query`)
    if (path && url.pathname !== path) throw new ConfigError(`${name} must use ${path}`)
    return url.toString()
  }
  return {
    callbackUrl: parse('WOOCOMMERCE_CALLBACK_URL', callbackUrl, WOOCOMMERCE_KEYS_PATH),
    returnUrl: parse('WOOCOMMERCE_RETURN_URL', returnUrl),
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
  const oauth = oauthConfig(env, environment === 'production')

  if (environment !== 'production') {
    const key = env['AERA_CREDENTIALS_KEY']
    return {
      mode: 'local',
      corsOrigins: origins(env['AERA_API_CORS_ORIGINS'] ?? LOCAL_DESKTOP_ORIGINS.join(',')),
      ...(key ? { credentialsKeyBase64: key } : {}),
      restEgress,
      ...(telegram ? { telegram } : {}),
      ...(oauth ? { oauth } : {}),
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
  const smtpHost = env['AERA_SMTP_HOST']?.trim()
  const smtpPortRaw = env['AERA_SMTP_PORT']?.trim()
  const smtpUsername = env['AERA_SMTP_USERNAME']?.trim()
  const smtpPassword = env['AERA_SMTP_PASSWORD']
  const emailFrom = env['AERA_EMAIL_FROM']?.trim()
  const emailVerifyUrl = env['AERA_EMAIL_VERIFY_URL']?.trim()
  const hasAnyEmailConfig = Boolean(
    emailProvider ||
    resendApiKey ||
    smtpHost ||
    smtpPortRaw ||
    smtpUsername ||
    smtpPassword ||
    emailFrom ||
    emailVerifyUrl,
  )
  let email: ProductionApiConfig['email']
  if (hasAnyEmailConfig) {
    if (!emailProvider) throw missing('AERA_EMAIL_PROVIDER')
    if (!emailFrom) throw missing('AERA_EMAIL_FROM')
    if (!emailVerifyUrl) throw missing('AERA_EMAIL_VERIFY_URL')
    if (!isHttpsVerificationUrl(emailVerifyUrl))
      throw new ConfigError(
        'AERA_EMAIL_VERIFY_URL must be an HTTPS URL with a path and without credentials, query, or fragment',
      )

    if (emailProvider === 'resend') {
      if (!resendApiKey) throw missing('AERA_RESEND_API_KEY')
      email = {
        provider: emailProvider,
        apiKey: resendApiKey,
        from: emailFrom,
        verifyUrl: emailVerifyUrl,
      }
    } else if (emailProvider === 'smtp') {
      if (!smtpHost) throw missing('AERA_SMTP_HOST')
      if (!SMTP_HOST.test(smtpHost) || smtpHost.includes('..'))
        throw new ConfigError('AERA_SMTP_HOST must be a DNS hostname')
      if (!smtpPortRaw) throw missing('AERA_SMTP_PORT')
      const smtpPort = Number(smtpPortRaw)
      if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65_535)
        throw new ConfigError('AERA_SMTP_PORT must be a TCP port')
      if (!smtpUsername) throw missing('AERA_SMTP_USERNAME')
      if (!smtpPassword) throw missing('AERA_SMTP_PASSWORD')
      if (/[\r\n\0]/.test(smtpUsername) || smtpPassword.includes('\0'))
        throw new ConfigError('SMTP credentials contain invalid control characters')
      email = {
        provider: emailProvider,
        host: smtpHost,
        port: smtpPort,
        username: smtpUsername,
        password: smtpPassword,
        from: emailFrom,
        verifyUrl: emailVerifyUrl,
      }
    } else {
      throw new ConfigError(`AERA_EMAIL_PROVIDER "${emailProvider}" is not supported`)
    }
  }

  return {
    mode: 'production',
    production: {
      databaseUrl,
      credentialsKeyBase64,
      corsOrigins,
      auth: { provider, registrationOpen: registration === 'open' && Boolean(email) },
      ...(email ? { email } : {}),
      restEgress,
    },
    ...(telegram ? { telegram } : {}),
    ...(oauth ? { oauth } : {}),
    buildSha: commitSha,
    host,
    port,
  }
}
