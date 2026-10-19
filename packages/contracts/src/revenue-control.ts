export const REVENUE_CONTROL_CHECKOUT_PROVIDERS = [
  'TBANK',
  'CLOUDPAYMENTS',
  'YOOKASSA',
  'NONE',
] as const

export type RevenueControlCheckoutProvider =
  (typeof REVENUE_CONTROL_CHECKOUT_PROVIDERS)[number]

/**
 * Public checkout authority consumed by Website/BFF clients.
 * Only the server composition layer may project this object.
 */
export type RevenueControlCheckoutDto = {
  ready: boolean
  provider: RevenueControlCheckoutProvider
}

/**
 * New Revenue Control checkout intentionally fails closed for legacy/historical providers.
 * YooKassa may remain in historical records, but it cannot enable new checkout.
 */
export function revenueControlCheckoutDto(input: {
  provider: RevenueControlCheckoutProvider
  providerReady: boolean
}): RevenueControlCheckoutDto {
  const supported = input.provider === 'TBANK' || input.provider === 'CLOUDPAYMENTS'
  return {
    provider: input.provider,
    ready: supported && input.providerReady,
  }
}
