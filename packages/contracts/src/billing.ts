import type {
  BillingPeriod,
  CheckoutAttemptStatus,
  PaymentStatus,
  PlanCode,
  SubscriptionStatus,
} from '@aera/domain'
import type { WorkspaceEntitlementsDto } from './entitlements'

export type BillingMoneyDto = {
  amountMinor: number
  currency: 'RUB'
  billingPeriod: BillingPeriod
}

export type BillingCatalogPlanDto = {
  code: PlanCode
  name: string
  price: BillingMoneyDto
}

export type BillingCenterSubscriptionDto = {
  status: SubscriptionStatus
  plan: {
    code: PlanCode
    name: string
  } | null
  currentPeriodStart: string | null
  currentPeriodEnd: string | null
  cancelAtPeriodEnd: boolean
  canceledAt: string | null
  basePlanPrice: BillingMoneyDto | null
  integrationSlots: {
    quantity: number
    unitPrice: BillingMoneyDto
  } | null
}

export type BillingCenterCheckoutDto = {
  checkoutId: string
  status: Extract<CheckoutAttemptStatus, 'CREATED' | 'PROVIDER_PENDING'>
  planCode: PlanCode
  integrationSlotQuantity: number
  amountMinor: number
  currency: 'RUB'
  confirmationUrl: string | null
  createdAt: string
  updatedAt: string
}

export type BillingCenterPaymentDto = {
  status: PaymentStatus
  amountMinor: number
  currency: 'RUB'
  refundedAmountMinor: number
  paidAt: string | null
  createdAt: string
  updatedAt: string
}

export type BillingCenterDto = {
  workspaceId: string
  effectiveAccess: WorkspaceEntitlementsDto['effectiveAccess']
  subscription: BillingCenterSubscriptionDto | null
  catalog: {
    plans: BillingCatalogPlanDto[]
    integrationSlotUnitPrice: BillingMoneyDto | null
  }
  openCheckout: BillingCenterCheckoutDto | null
  latestPayment: BillingCenterPaymentDto | null
  actions: {
    canCheckout: boolean
    canCancel: boolean
    canResume: boolean
  }
}

export type BillingCheckoutRequestDto = {
  planCode: PlanCode
  integrationSlotQuantity: number
}

export type BillingCheckoutResponseDto = {
  checkoutId: string
  confirmationUrl: string
  amountMinor: number
  currency: 'RUB'
}

export type BillingSubscriptionLifecycleDto = {
  workspaceId: string
  status: SubscriptionStatus
  currentPeriodStart: string | null
  currentPeriodEnd: string | null
  cancelAtPeriodEnd: boolean
  canceledAt: string | null
}
