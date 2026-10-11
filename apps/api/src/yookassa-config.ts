import type { YooKassaConfig } from './yookassa'

export type YooKassaEnv = Readonly<Record<string, string | undefined>>

export function loadYooKassaConfig(env: YooKassaEnv): YooKassaConfig | undefined {
  const shopId = env['AERA_YOOKASSA_SHOP_ID']?.trim()
  const secretKey = env['AERA_YOOKASSA_SECRET_KEY']
  const returnUrl = env['AERA_YOOKASSA_RETURN_URL']?.trim()
  const configured = Boolean(shopId || secretKey || returnUrl)
  if (!configured) return undefined

  if (!shopId) throw new Error('AERA_YOOKASSA_SHOP_ID is required when YooKassa is configured')
  if (!secretKey)
    throw new Error('AERA_YOOKASSA_SECRET_KEY is required when YooKassa is configured')
  if (!returnUrl)
    throw new Error('AERA_YOOKASSA_RETURN_URL is required when YooKassa is configured')
  if (shopId.length > 64 || /[\r\n\0:]/.test(shopId))
    throw new Error('AERA_YOOKASSA_SHOP_ID has invalid characters or length')
  if (secretKey.length > 256 || /[\r\n\0]/.test(secretKey))
    throw new Error('AERA_YOOKASSA_SECRET_KEY has invalid characters or length')

  let parsed: URL
  try {
    parsed = new URL(returnUrl)
  } catch {
    throw new Error('AERA_YOOKASSA_RETURN_URL must be an absolute HTTPS URL')
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    parsed.origin === 'null'
  )
    throw new Error(
      'AERA_YOOKASSA_RETURN_URL must be an absolute HTTPS URL without credentials/hash',
    )

  return { shopId, secretKey, returnUrl: parsed.href }
}
