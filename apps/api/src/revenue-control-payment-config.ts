import type { CloudPaymentsConfig } from './cloudpayments'
import type { TBankConfig } from './tbank'

export type PaymentProviderEnv = Readonly<Record<string, string | undefined>>

export type RevenueControlPaymentProviderConfig = {
  tbank?: TBankConfig
  cloudPayments?: CloudPaymentsConfig
}

function enabled(env: PaymentProviderEnv, key: string): boolean {
  const raw = env[key]?.trim().toLowerCase()
  if (!raw) return false
  if (raw === 'true') return true
  if (raw === 'false') return false
  throw new Error(`${key} must be "true" or "false"`)
}

function required(env: PaymentProviderEnv, key: string): string {
  const value = env[key]?.trim()
  if (!value) throw new Error(`${key} is required when checkout provider is enabled`)
  if (/[\r\n\0]/.test(value)) throw new Error(`${key} contains invalid control characters`)
  return value
}

function optional(env: PaymentProviderEnv, key: string): string | undefined {
  const value = env[key]?.trim()
  if (!value) return undefined
  if (/[\r\n\0]/.test(value)) throw new Error(`${key} contains invalid control characters`)
  return value
}

/**
 * Credentials may be staged in the environment without exposing checkout. A provider becomes
 * authoritative only when its explicit enable flag is true and all required fields validate.
 */
export function loadRevenueControlPaymentProviderConfig(
  env: PaymentProviderEnv,
): RevenueControlPaymentProviderConfig {
  const result: RevenueControlPaymentProviderConfig = {}

  if (enabled(env, 'AERA_TBANK_CHECKOUT_ENABLED')) {
    result.tbank = {
      terminalKey: required(env, 'AERA_TBANK_TERMINAL_KEY'),
      password: required(env, 'AERA_TBANK_PASSWORD'),
      notificationUrl: required(env, 'AERA_TBANK_NOTIFICATION_URL'),
      ...(optional(env, 'AERA_TBANK_SUCCESS_URL')
        ? { successUrl: optional(env, 'AERA_TBANK_SUCCESS_URL')! }
        : {}),
      ...(optional(env, 'AERA_TBANK_FAIL_URL')
        ? { failUrl: optional(env, 'AERA_TBANK_FAIL_URL')! }
        : {}),
    }
  }

  if (enabled(env, 'AERA_CLOUDPAYMENTS_CHECKOUT_ENABLED')) {
    result.cloudPayments = {
      publicId: required(env, 'AERA_CLOUDPAYMENTS_PUBLIC_ID'),
      apiSecret: required(env, 'AERA_CLOUDPAYMENTS_API_SECRET'),
      ...(optional(env, 'AERA_CLOUDPAYMENTS_SUCCESS_URL')
        ? { successUrl: optional(env, 'AERA_CLOUDPAYMENTS_SUCCESS_URL')! }
        : {}),
      ...(optional(env, 'AERA_CLOUDPAYMENTS_FAIL_URL')
        ? { failUrl: optional(env, 'AERA_CLOUDPAYMENTS_FAIL_URL')! }
        : {}),
    }
  }

  return result
}
