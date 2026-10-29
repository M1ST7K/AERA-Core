export type MaxRuntimeConfig = {
  botToken: string
  botUsername: string
  webhookSecret: string
  publicBaseUrl: string
}

type Env = Readonly<Record<string, string | undefined>>

const USERNAME = /^[A-Za-z0-9_.-]{2,64}$/
const SECRET = /^[A-Za-z0-9_-]{5,256}$/

function exactOrigin(value: string, production: boolean): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('AERA_MAX_PUBLIC_BASE_URL must be an absolute URL')
  }
  if (url.origin !== value || url.username || url.password || url.search || url.hash)
    throw new Error('AERA_MAX_PUBLIC_BASE_URL must be an exact origin')
  if (production && url.protocol !== 'https:')
    throw new Error('AERA_MAX_PUBLIC_BASE_URL must use HTTPS in production')
  return value
}

/** All-or-nothing MAX configuration. Partial production config fails startup instead of lying. */
export function loadMaxRuntimeConfig(env: Env, production: boolean): MaxRuntimeConfig | undefined {
  const botToken = env['AERA_MAX_BOT_TOKEN']?.trim() ?? ''
  const botUsername = env['AERA_MAX_BOT_USERNAME']?.trim().replace(/^@/, '') ?? ''
  const webhookSecret = env['AERA_MAX_WEBHOOK_SECRET']?.trim() ?? ''
  const publicBaseUrl = env['AERA_MAX_PUBLIC_BASE_URL']?.trim() ?? ''
  if (!botToken && !botUsername && !webhookSecret && !publicBaseUrl) return undefined
  if (!botToken || botToken.length < 16 || botToken.length > 512)
    throw new Error('AERA_MAX_BOT_TOKEN is required and must be 16-512 characters')
  if (!USERNAME.test(botUsername))
    throw new Error('AERA_MAX_BOT_USERNAME must be a valid MAX public bot name')
  if (!SECRET.test(webhookSecret))
    throw new Error('AERA_MAX_WEBHOOK_SECRET must be 5-256 letters, digits, underscores or hyphens')
  return {
    botToken,
    botUsername,
    webhookSecret,
    publicBaseUrl: exactOrigin(publicBaseUrl, production),
  }
}
