import type { BillingAccountDto } from '@aera/contracts'
import {
  BillingConflictError,
  BillingProviderUnconfiguredError,
  BillingWebhookInvalidError,
  type BillingService,
  type CheckoutKind,
} from '@aera/billing'
import {
  CRM_PACKAGE_CATALOG,
  INCLUDED_CRM_CONNECTIONS,
  aiUsageWarning,
  trialDaysRemaining,
  type AddonId,
  type AiPackageId,
  type BillingInterval,
  type CrmPackageId,
  type PlanId,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'

export function accountDto(
  overview: NonNullable<Awaited<ReturnType<BillingService['overview']>>>,
  at: Date,
): BillingAccountDto {
  const { account, entitlements, usage, usageContext, invoices } = overview
  const extra = CRM_PACKAGE_CATALOG[account.crmPackageId].extraSlots
  return {
    exempt: account.exempt,
    status: account.status,
    planId: account.planId,
    interval: account.interval,
    trialDaysRemaining: trialDaysRemaining(account, at),
    currentPeriodEnd: account.currentPeriodEnd,
    cancelAtPeriodEnd: account.cancelAtPeriodEnd,
    scheduledPlanId: account.scheduledPlanId,
    crm: {
      included: INCLUDED_CRM_CONNECTIONS,
      extra,
      used: usageContext.crmUsed,
      max: entitlements.maxCrmConnections,
      packageId: account.crmPackageId,
    },
    addons: account.addons,
    autoTopUp: account.autoTopUp,
    entitlements: {
      writesAllowed: entitlements.writesAllowed,
      aiActionsAllowed: entitlements.aiActionsAllowed,
      maxUsers: entitlements.maxUsers,
      maxAiActions: entitlements.maxAiActions,
      aiPro: entitlements.aiPro,
      analyticsPro: entitlements.analyticsPro,
      callIntelligence: entitlements.callIntelligence,
      whiteLabel: entitlements.whiteLabel,
    },
    usage: {
      aiActionsUsed: usage.aiActionsUsed,
      aiActionsLimit: entitlements.maxAiActions,
      warning: aiUsageWarning(usage.aiActionsUsed, entitlements.maxAiActions),
    },
    invoices: invoices.map((invoice) => ({
      id: invoice.id,
      amountMinor: invoice.amountMinor,
      currency: 'RUB',
      status: invoice.status,
      hostedUrl: invoice.hostedUrl,
      createdAt: invoice.createdAt,
    })),
    paused: entitlements.writesAllowed ? null : { automations: true, ai: true, sync: true },
  }
}

export function parseCheckout(body: unknown): CheckoutKind {
  if (!body || typeof body !== 'object') throw new BillingConflictError('billing.invalidRequest')
  const value = body as Record<string, unknown>
  const kind = value['kind']
  if (kind === 'subscribe') {
    const planId = value['planId']
    const interval = value['interval']
    if (!isPlan(planId) || !isInterval(interval))
      throw new BillingConflictError('billing.invalidRequest')
    return { kind, planId, interval }
  }
  if (kind === 'upgrade') {
    const planId = value['planId']
    if (!isPlan(planId)) throw new BillingConflictError('billing.invalidRequest')
    return { kind, planId }
  }
  if (kind === 'addon') {
    const addonId = value['addonId']
    const enabled = value['enabled']
    if (!isAddon(addonId) || typeof enabled !== 'boolean')
      throw new BillingConflictError('billing.invalidRequest')
    return { kind, addonId, enabled }
  }
  if (kind === 'crm_package') {
    const packageId = value['packageId']
    if (!isCrm(packageId)) throw new BillingConflictError('billing.invalidRequest')
    return { kind, packageId }
  }
  if (kind === 'ai_pack') {
    const packageId = value['packageId']
    if (!isAi(packageId)) throw new BillingConflictError('billing.invalidRequest')
    return { kind, packageId }
  }
  if (kind === 'setup') {
    const serviceId = value['serviceId']
    if (serviceId !== 'setup' && serviceId !== 'setup_pro')
      throw new BillingConflictError('billing.invalidRequest')
    return { kind, serviceId }
  }
  throw new BillingConflictError('billing.invalidRequest')
}

function isPlan(value: unknown): value is PlanId {
  return value === 'start' || value === 'business' || value === 'pro' || value === 'enterprise'
}
function isInterval(value: unknown): value is BillingInterval {
  return value === 'month' || value === 'year'
}
function isAddon(value: unknown): value is AddonId {
  return (
    value === 'ai_pro' ||
    value === 'analytics_pro' ||
    value === 'call_intelligence' ||
    value === 'white_label'
  )
}
function isCrm(value: unknown): value is CrmPackageId {
  return (
    value === 'none' ||
    value === 'plus1' ||
    value === 'plus3' ||
    value === 'plus5' ||
    value === 'plus9'
  )
}
function isAi(value: unknown): value is AiPackageId {
  return value === 'ai_5k' || value === 'ai_20k' || value === 'ai_50k' || value === 'ai_200k'
}

export function mapBillingError(
  err: unknown,
): { status: 400 | 401 | 409 | 503; code: string; messageKey: string } | null {
  if (err instanceof BillingProviderUnconfiguredError)
    return { status: 503, code: err.code, messageKey: 'billing.providerUnavailable' }
  if (err instanceof BillingWebhookInvalidError)
    return { status: 401, code: err.code, messageKey: 'billing.webhookInvalid' }
  if (err instanceof BillingConflictError)
    return { status: 409, code: err.code, messageKey: err.messageKey }
  return null
}

export async function usageContextFor(store: TenantStore, workspaceId: string) {
  const repo = await store.forWorkspace(workspaceId)
  const connections = await repo.listConnections()
  const crmUsed = connections.filter(
    (c) => c.kind === 'business' && c.health.status !== 'disconnected',
  ).length
  return { users: 1, crmUsed, activeAutomations: 0 }
}
