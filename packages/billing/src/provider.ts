import type {
  AddonId,
  AiPackageId,
  BillingAccount,
  BillingEventType,
  BillingInterval,
  BillingQuote,
  BillingUsage,
  CrmPackageId,
  PlanId,
} from '@aera/domain'

export type { BillingUsage }

export type BillingInvoice = {
  id: string
  workspaceId: string
  providerInvoiceId: string
  amountMinor: number
  currency: 'RUB'
  status: 'open' | 'paid' | 'void' | 'uncollectible'
  hostedUrl: string | null
  createdAt: string
}

export type BillingEvent = {
  id: string
  workspaceId: string
  type: BillingEventType
  at: string
  actorId: string | null
  providerEventId: string | null
  details: Record<string, string | number | boolean | null>
}

export interface BillingRepository {
  getAccount(workspaceId: string): Promise<BillingAccount | null>
  saveAccount(account: BillingAccount): Promise<void>
  getUsage(workspaceId: string, periodStart: string): Promise<BillingUsage | null>
  saveUsage(usage: BillingUsage): Promise<void>
  listInvoices(workspaceId: string): Promise<BillingInvoice[]>
  saveInvoice(invoice: BillingInvoice): Promise<void>
  appendEvent(event: BillingEvent): Promise<boolean>
  getEventByProviderId(providerEventId: string): Promise<BillingEvent | null>
}

export type CheckoutKind =
  | { kind: 'subscribe'; planId: PlanId; interval: BillingInterval }
  | { kind: 'upgrade'; planId: PlanId }
  | { kind: 'addon'; addonId: AddonId; enabled: boolean }
  | { kind: 'crm_package'; packageId: CrmPackageId }
  | { kind: 'ai_pack'; packageId: AiPackageId }
  | { kind: 'setup'; serviceId: 'setup' | 'setup_pro' }

export type CheckoutSession = {
  id: string
  workspaceId: string
  url: string | null
  quote: BillingQuote
  request: CheckoutKind
}

export type ProviderWebhook = {
  headers: Record<string, string | undefined>
  rawBody: string
}

export type ProviderEvent =
  | {
      type: 'checkout.completed'
      id: string
      workspaceId: string
      checkoutId: string
      request: CheckoutKind
      customerId: string
      subscriptionId: string | null
      invoice: BillingInvoice | null
    }
  | {
      type: 'invoice.paid'
      id: string
      workspaceId: string
      invoice: BillingInvoice
    }
  | {
      type: 'invoice.payment_failed'
      id: string
      workspaceId: string
      at: string
    }
  | {
      type: 'subscription.canceled'
      id: string
      workspaceId: string
    }

export class BillingProviderUnconfiguredError extends Error {
  readonly code = 'BILLING_PROVIDER_UNCONFIGURED'
  constructor() {
    super('Billing provider is not configured')
    this.name = 'BillingProviderUnconfiguredError'
  }
}

export class BillingWebhookInvalidError extends Error {
  readonly code = 'BILLING_WEBHOOK_INVALID'
  constructor() {
    super('Billing webhook rejected')
    this.name = 'BillingWebhookInvalidError'
  }
}

/**
 * Payment processor port. Core never names a processor. Production uses the unconfigured
 * adapter until a real processor is wired with server-side secrets.
 */
export interface BillingProvider {
  readonly configured: boolean
  createCheckout(input: {
    workspaceId: string
    request: CheckoutKind
    quote: BillingQuote
    successUrl: string
    cancelUrl: string
  }): Promise<CheckoutSession>
  parseWebhook(webhook: ProviderWebhook): Promise<ProviderEvent>
}

export const unconfiguredBillingProvider: BillingProvider = {
  configured: false,
  createCheckout: async () => {
    throw new BillingProviderUnconfiguredError()
  },
  parseWebhook: async () => {
    throw new BillingWebhookInvalidError()
  },
}
