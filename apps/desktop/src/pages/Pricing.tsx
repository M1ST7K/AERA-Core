import { ApiError } from '@aera/api-client'
import { Card, EmptyState, Spinner, formatMoneyMinor, useI18n } from '@aera/ui'
import { Link, useNavigate } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import {
  useBillingSummary,
  useChangeSubscriptionPlan,
  useConnections,
  useCreateBillingCheckout,
  usePricing,
} from '../queries'
import { useWorkspace } from '../state'
import { PageHeader } from './common'

type ExtraSlots = 0 | 1 | 3 | 5 | 9

export function PricingPage() {
  const { t, locale } = useI18n()
  const { workspace } = useWorkspace()
  const canManageBilling = workspace.permissions.includes('billing.manage')
  const navigate = useNavigate()
  const pricing = usePricing()
  const billing = useBillingSummary(canManageBilling)
  const checkout = useCreateBillingCheckout()
  const changePlan = useChangeSubscriptionPlan()
  const connections = useConnections(canManageBilling)
  const [extraSlots, setExtraSlots] = useState<ExtraSlots>(0)
  const [keepIntegrationIds, setKeepIntegrationIds] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const idempotencyKeys = useRef(new Map<string, string>())

  useEffect(() => {
    setKeepIntegrationIds([])
  }, [extraSlots])

  useEffect(() => {
    setKeepIntegrationIds([])
    setError(null)
    idempotencyKeys.current.clear()
  }, [workspace.id])

  if (
    pricing.isPending ||
    (canManageBilling && (billing.isPending || connections.isPending))
  )
    return <Spinner label={t('app.loading')} />
  if (
    pricing.isError ||
    (canManageBilling && (billing.isError || connections.isError))
  )
    return (
      <Card>
        <EmptyState
          title={t('errors.generic')}
          action={
            <button
              type="button"
              className="aera-button"
              onClick={() => {
                void pricing.refetch()
                if (canManageBilling) {
                  void billing.refetch()
                  void connections.refetch()
                }
              }}
            >
              {t('app.retry')}
            </button>
          }
        />
      </Card>
    )

  const selectedAddon =
    extraSlots === 0
      ? null
      : pricing.data.crmAddons.find((addon) => addon.extraSlots === extraSlots) ?? null

  const billingData = canManageBilling ? (billing.data ?? null) : null
  const businessConnections = (canManageBilling ? connections.data?.connections ?? [] : []).filter(
    (connection) => connection.kind === 'business' && connection.status !== 'disconnected',
  )
  const subscriptionStatus = billingData?.subscription?.status ?? 'NONE'
  const cancelScheduled = billingData?.subscription?.cancelAtPeriodEnd ?? false
  const hasPaidConfiguration = billingData?.currentPlan != null
  const changingExisting =
    hasPaidConfiguration && subscriptionStatus === 'ACTIVE' && !cancelScheduled
  const checkoutEligible =
    subscriptionStatus === 'NONE' ||
    subscriptionStatus === 'TRIALING' ||
    subscriptionStatus === 'CANCELED' ||
    subscriptionStatus === 'EXPIRED'
  const billingActionAllowed = changingExisting || checkoutEligible
  const targetTotalCrmSlots = 1 + extraSlots
  const needsKeepSelection =
    changingExisting && businessConnections.length > targetTotalCrmSlots
  const checkoutCapacityTooLow =
    !changingExisting &&
    checkoutEligible &&
    businessConnections.length > targetTotalCrmSlots

  const toggleKeep = (connectionId: string) => {
    setKeepIntegrationIds((current) =>
      current.includes(connectionId)
        ? current.filter((id) => id !== connectionId)
        : current.length < targetTotalCrmSlots
          ? [...current, connectionId]
          : current,
    )
  }

  const startBillingAction = async (planCode: 'START' | 'BUSINESS' | 'PRO') => {
    setError(null)
    const actionFingerprint = JSON.stringify({
      kind: changingExisting ? 'change' : 'checkout',
      planCode,
      billingPeriod: 'MONTH',
      extraSlots,
      keepIntegrationIds: [...keepIntegrationIds].sort(),
    })
    let idempotencyKey = idempotencyKeys.current.get(actionFingerprint)
    if (!idempotencyKey) {
      idempotencyKey = `desktop_${crypto.randomUUID()}`
      idempotencyKeys.current.set(actionFingerprint, idempotencyKey)
    }
    try {
      if (!billingActionAllowed) {
        setError('billing.change.unavailableState')
        return
      }
      if (checkoutCapacityTooLow) {
        setError('billing.checkout.capacityTooLow')
        return
      }
      if (changingExisting) {
        if (needsKeepSelection && keepIntegrationIds.length !== targetTotalCrmSlots) {
          setError('billing.change.keepRequired')
          return
        }
        await changePlan.mutateAsync({
          change: {
            planCode,
            billingPeriod: 'MONTH',
            addons: { crmSlots: extraSlots },
            keepIntegrationIds: needsKeepSelection ? keepIntegrationIds : [],
          },
          idempotencyKey,
        })
        idempotencyKeys.current.delete(actionFingerprint)
        void navigate({ to: '/settings/billing' })
        return
      }

      const result = await checkout.mutateAsync({
        selection: {
          planCode,
          billingPeriod: 'MONTH',
          addons: { crmSlots: extraSlots },
        },
        idempotencyKey,
      })
      idempotencyKeys.current.delete(actionFingerprint)
      if (result.redirectUrl) {
        try {
          window.sessionStorage.setItem(`aera.billing.redirect.${result.id}`, result.redirectUrl)
        } catch {
          // Redirect URL is recoverable from the provider flow; storage is convenience only.
        }
        window.open(result.redirectUrl, '_blank', 'noopener,noreferrer')
      }
      void navigate({
        to: '/billing/result',
        search: { checkoutId: result.id },
      })
    } catch (e) {
      setError(e instanceof ApiError ? e.messageKey : 'errors.generic')
    }
  }

  return (
    <div className="page billing-page">
      <PageHeader title={t('billing.pricing.title')}>
        {canManageBilling && (
          <Link to="/settings/billing" className="aera-button aera-button--secondary">
            {t('billing.openCenter')}
          </Link>
        )}
      </PageHeader>

      <Card variant="premium" className="billing-pricing-hero">
        <div>
          <span className="billing-eyebrow">{t('billing.pricing.eyebrow')}</span>
          <h2>{t('billing.pricing.heading')}</h2>
          <p>{t('billing.pricing.body')}</p>
        </div>
        <div className="billing-addon-picker">
          <label htmlFor="billing-extra-crm">{t('billing.pricing.extraCrm')}</label>
          <select
            id="billing-extra-crm"
            value={extraSlots}
            onChange={(event) => setExtraSlots(Number(event.target.value) as ExtraSlots)}
          >
            <option value={0}>{t('billing.pricing.noAddon')}</option>
            {pricing.data.crmAddons.map((addon) => {
              const price = addon.prices.find((candidate) => candidate.billingPeriod === 'MONTH')
              return (
                <option key={addon.id} value={addon.extraSlots}>
                  {t('billing.pricing.addonOption', {
                    count: addon.extraSlots,
                    price: price
                      ? formatMoneyMinor(price.amountMinor, price.currency, locale)
                      : t('value.unknown'),
                  })}
                </option>
              )
            })}
          </select>
          <span>
            {selectedAddon
              ? t('billing.pricing.totalCapacity', { count: 1 + selectedAddon.extraSlots })
              : t('billing.pricing.includedOne')}
          </span>
        </div>
      </Card>

      {needsKeepSelection && (
        <Card className="billing-keep-selector" title={t('billing.change.keepTitle')}>
          <p className="aera-muted">
            {t('billing.change.keepBody', {
              current: businessConnections.length,
              target: targetTotalCrmSlots,
            })}
          </p>
          <div className="billing-keep-list">
            {businessConnections.map((connection) => {
              const checked = keepIntegrationIds.includes(connection.id)
              return (
                <label key={connection.id} className={`billing-keep-item${checked ? ' is-selected' : ''}`}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleKeep(connection.id)}
                  />
                  <span>
                    <strong>{connection.displayName}</strong>
                    <small>{connection.accountDescriptor}</small>
                  </span>
                </label>
              )
            })}
          </div>
          <div className="billing-keep-count">
            {t('billing.change.keepCount', {
              selected: keepIntegrationIds.length,
              target: targetTotalCrmSlots,
            })}
          </div>
        </Card>
      )}

      {billingData?.pendingChange != null && (
        <div className="billing-notice" role="status">
          {t('billing.change.pending')}
        </div>
      )}

      {checkoutCapacityTooLow && (
        <div className="billing-notice billing-notice--warning" role="status">
          {t('billing.checkout.capacityTooLow', {
            used: businessConnections.length,
            target: targetTotalCrmSlots,
          })}
        </div>
      )}

      {canManageBilling &&
        billingData !== null &&
        !billingActionAllowed &&
        billingData.pendingChange === null && (
          <div className="billing-notice billing-notice--warning" role="status">
            {subscriptionStatus === 'PAST_DUE' || subscriptionStatus === 'GRACE_PERIOD'
              ? t('billing.paymentRecoveryPending')
              : t('billing.change.unavailableState')}
          </div>
        )}

      {canManageBilling && billingData !== null && !billingData.providerConfigured && (
        <div className="billing-notice billing-notice--warning" role="status">
          {t('billing.providerUnavailable')}
        </div>
      )}

      <div className="billing-plan-grid">
        {pricing.data.plans.map((plan) => {
          const price = plan.prices.find((candidate) => candidate.billingPeriod === 'MONTH')
          const current = billingData?.currentPlan?.id === plan.id
          const sameConfiguration =
            changingExisting && current && billingData?.crm.extraPurchased === extraSlots
          const reactivating =
            hasPaidConfiguration &&
            (subscriptionStatus === 'EXPIRED' || subscriptionStatus === 'CANCELED')
          return (
            <Card key={plan.id} className={`billing-plan-card${current ? ' is-current' : ''}`}>
              <div className="billing-plan-card__head">
                <div>
                  <span className="billing-eyebrow">{plan.code}</span>
                  <h2>{plan.name}</h2>
                </div>
                {current && <span className="billing-status-pill">{t('billing.currentPlan')}</span>}
              </div>
              <div className="billing-plan-price">
                {price
                  ? formatMoneyMinor(price.amountMinor, price.currency, locale)
                  : t('value.unknown')}
                <span>{t('billing.perMonth')}</span>
              </div>
              <p>{t('billing.pricing.oneCrmIncluded')}</p>
              <button
                type="button"
                className="aera-button"
                disabled={
                  !canManageBilling ||
                  !billingData?.providerConfigured ||
                  checkout.isPending ||
                  changePlan.isPending ||
                  billingData?.pendingChange != null ||
                  !billingActionAllowed ||
                  checkoutCapacityTooLow ||
                  sameConfiguration ||
                  (needsKeepSelection && keepIntegrationIds.length !== targetTotalCrmSlots)
                }
                onClick={() => void startBillingAction(plan.code)}
              >
                {sameConfiguration
                  ? t('billing.currentPlan')
                  : checkout.isPending || changePlan.isPending
                    ? t('app.loading')
                    : changingExisting
                      ? t('billing.change.submit')
                      : reactivating
                        ? t('billing.reactivate')
                        : t('billing.pricing.checkout')}
              </button>
            </Card>
          )
        })}
      </div>

      {!canManageBilling && (
        <p className="aera-muted">{t('billing.ownerOnly')}</p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {t(error)}
        </p>
      )}
      <p className="aera-muted billing-footnote">{t('billing.pricing.serverTotal')}</p>
    </div>
  )
}
