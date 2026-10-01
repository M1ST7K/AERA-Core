import { Card, EmptyState, Spinner, formatMoneyMinor, useI18n } from '@aera/ui'
import { Link } from '@tanstack/react-router'
import { useBillingSummary, useCancelSubscription, useResumeSubscription } from '../queries'
import { useWorkspace } from '../state'
import { PageHeader } from './common'

function displayDate(value: string | null, locale: string): string {
  return value ? new Date(value).toLocaleString(locale) : '—'
}

export function BillingPage() {
  const { t, locale } = useI18n()
  const { workspace } = useWorkspace()
  const canManageBilling = workspace.permissions.includes('billing.manage')
  const summary = useBillingSummary(canManageBilling)
  const cancel = useCancelSubscription()
  const resume = useResumeSubscription()

  if (!canManageBilling)
    return (
      <div className="page billing-page">
        <PageHeader title={t('billing.center.title')} />
        <Card>
          <EmptyState title={t('billing.ownerOnly')} />
        </Card>
      </div>
    )

  if (summary.isPending) return <Spinner label={t('app.loading')} />
  if (summary.isError)
    return (
      <Card>
        <EmptyState
          title={t('errors.generic')}
          action={
            <button type="button" className="aera-button" onClick={() => void summary.refetch()}>
              {t('app.retry')}
            </button>
          }
        />
      </Card>
    )

  const data = summary.data
  const status = data.subscription?.status ?? 'NONE'
  const canCancel =
    data.providerConfigured &&
    status === 'ACTIVE' &&
    !data.subscription?.cancelAtPeriodEnd &&
    data.pendingChange === null
  const canResume =
    data.providerConfigured && status === 'ACTIVE' && data.subscription?.cancelAtPeriodEnd

  return (
    <div className="page billing-page">
      <PageHeader title={t('billing.center.title')}>
        <div className="billing-header-actions">
          {status === 'ACTIVE' &&
            !data.subscription?.cancelAtPeriodEnd &&
            data.pendingChange === null &&
            data.providerConfigured && (
              <Link to="/pricing" className="aera-button aera-button--secondary">
                {t('billing.changePlan')}
              </Link>
            )}
          {(status === 'NONE' ||
            status === 'TRIALING' ||
            status === 'EXPIRED' ||
            status === 'CANCELED') && (
            <Link to="/pricing" className="aera-button aera-button--secondary">
              {status === 'EXPIRED' || status === 'CANCELED'
                ? t('billing.reactivate')
                : t('billing.choosePlan')}
            </Link>
          )}
          <Link to="/settings/billing/history" className="aera-button aera-button--secondary">
            {t('billing.history.title')}
          </Link>
        </div>
      </PageHeader>

      {(status === 'PAST_DUE' || status === 'GRACE_PERIOD') && (
        <div className="billing-notice billing-notice--warning" role="status">
          {status === 'PAST_DUE' ? t('billing.pastDue') : t('billing.gracePeriod')}
        </div>
      )}
      {(status === 'EXPIRED' || status === 'CANCELED') && (
        <div className="billing-notice billing-notice--danger" role="status">
          {t('billing.expired')}
          <Link to="/pricing">{t('billing.reactivate')}</Link>
        </div>
      )}
      {data.pendingChange !== null && (
        <div className="billing-notice" role="status">
          {t('billing.change.pending')}
        </div>
      )}
      {data.subscription?.cancelAtPeriodEnd && (
        <div className="billing-notice" role="status">
          {t('billing.cancelScheduled', {
            at: displayDate(data.subscription.currentPeriodEnd, locale),
          })}
        </div>
      )}

      {data.pendingChange && (
        <Card
          className="billing-section-card billing-pending-change"
          title={t('billing.pendingChange.title')}
        >
          <div className="billing-pending-change__grid">
            <div>
              <span>{t('billing.pendingChange.plan')}</span>
              <strong>
                {data.pendingChange.targetPlan?.name ?? data.pendingChange.targetPlanId}
              </strong>
            </div>
            <div>
              <span>{t('billing.pendingChange.crm')}</span>
              <strong>{data.pendingChange.targetTotalCrmSlots}</strong>
            </div>
            <div>
              <span>{t('billing.pendingChange.mode')}</span>
              <strong>
                {data.pendingChange.mode === 'NEXT_PERIOD'
                  ? t('billing.pendingChange.nextPeriod')
                  : t('billing.pendingChange.immediate')}
              </strong>
            </div>
            <div>
              <span>{t('billing.pendingChange.effectiveAt')}</span>
              <strong>{displayDate(data.pendingChange.effectiveAt, locale)}</strong>
            </div>
          </div>
        </Card>
      )}

      <Card variant="premium" className="billing-current-card">
        <div className="billing-current-card__head">
          <div>
            <span className="billing-eyebrow">{t('billing.currentPlan')}</span>
            <h2>{data.currentPlan?.name ?? t('billing.noPaidPlan')}</h2>
          </div>
          <span className={`billing-status-pill billing-status-pill--${status.toLowerCase()}`}>
            {t(`billing.status.${status}`)}
          </span>
        </div>
        <div className="billing-facts">
          <div>
            <span>{t('billing.price')}</span>
            <strong>
              {data.amountMinor !== null
                ? formatMoneyMinor(data.amountMinor, data.currency, locale)
                : '—'}
            </strong>
          </div>
          <div>
            <span>{t('billing.period')}</span>
            <strong>
              {data.currentPrice?.billingPeriod === 'MONTH' ? t('billing.monthly') : '—'}
            </strong>
          </div>
          <div>
            <span>{t('billing.nextCharge')}</span>
            <strong>{displayDate(data.nextChargeAt, locale)}</strong>
          </div>
          <div>
            <span>{t('billing.paymentMethod')}</span>
            <strong>{data.paymentMethod?.label ?? t('billing.paymentMethodProvider')}</strong>
          </div>
        </div>
      </Card>

      <div className="billing-grid">
        <Card className="billing-section-card" title={t('billing.crm.title')}>
          <div className="billing-capacity">
            <strong>
              {data.crm.used} / {data.crm.purchasedTotal || '—'}
            </strong>
            <span>{t('billing.crm.used')}</span>
          </div>
          <div className="billing-capacity-bar" aria-hidden="true">
            <span
              style={{
                width:
                  data.crm.purchasedTotal > 0
                    ? `${Math.min(100, (data.crm.used / data.crm.purchasedTotal) * 100)}%`
                    : '0%',
              }}
            />
          </div>
          <p className="aera-muted">
            {data.crm.purchasedTotal > 0
              ? t('billing.crm.capacity', {
                  included: data.crm.included,
                  extra: data.crm.extraPurchased,
                })
              : t('billing.crm.noPaidCapacity')}
          </p>
          <Link to="/pricing" className="link-button">
            {t('billing.crm.change')}
          </Link>
        </Card>

        <Card className="billing-section-card" title={t('billing.subscriptionActions')}>
          {!data.providerConfigured && (
            <p className="aera-muted">{t('billing.providerUnavailable')}</p>
          )}
          {canCancel && (
            <button
              type="button"
              className="aera-button aera-button--secondary"
              disabled={cancel.isPending}
              onClick={() => void cancel.mutateAsync()}
            >
              {cancel.isPending ? t('app.loading') : t('billing.cancel')}
            </button>
          )}
          {canResume && (
            <button
              type="button"
              className="aera-button"
              disabled={resume.isPending}
              onClick={() => void resume.mutateAsync()}
            >
              {resume.isPending ? t('app.loading') : t('billing.resume')}
            </button>
          )}
          {!canCancel &&
            !canResume &&
            status !== 'PAST_DUE' &&
            status !== 'GRACE_PERIOD' &&
            data.pendingChange === null && (
              <Link to="/pricing" className="aera-button">
                {status === 'EXPIRED' || status === 'CANCELED'
                  ? t('billing.reactivate')
                  : t('billing.choosePlan')}
              </Link>
            )}
          {(status === 'PAST_DUE' || status === 'GRACE_PERIOD') && (
            <p className="aera-muted">{t('billing.paymentRecoveryPending')}</p>
          )}
          {(cancel.isError || resume.isError) && (
            <p className="form-error">{t('errors.generic')}</p>
          )}
        </Card>
      </div>
    </div>
  )
}
