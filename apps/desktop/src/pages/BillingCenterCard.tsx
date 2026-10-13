import { Card, formatMoneyMinor, useI18n } from '@aera/ui'
import {
  useBillingCenter,
  useCancelBillingSubscription,
  useResumeBillingSubscription,
} from '../queries'
import './BillingCenterCard.css'

function formatDate(value: string | null, locale: string): string | null {
  if (!value) return null
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime())) return null
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(parsed)
}

export function BillingCenterCard() {
  const { t, locale } = useI18n()
  const billing = useBillingCenter()
  const cancel = useCancelBillingSubscription()
  const resume = useResumeBillingSubscription()
  const busy = cancel.isPending || resume.isPending
  const actionFailed = cancel.isError || resume.isError

  if (billing.isPending) {
    return (
      <Card className="settings-card billing-center-card" title={t('billing.settings.title')}>
        <p className="aera-muted note">{t('billing.settings.loading')}</p>
      </Card>
    )
  }

  if (billing.isError || !billing.data) {
    return (
      <Card className="settings-card billing-center-card" title={t('billing.settings.title')}>
        <p className="form-error" role="alert">
          {t('billing.settings.unavailable')}
        </p>
        <button
          type="button"
          className="aera-button aera-button--secondary"
          onClick={() => void billing.refetch()}
        >
          {t('app.retry')}
        </button>
      </Card>
    )
  }

  const center = billing.data
  const subscription = center.subscription
  const basePrice = subscription?.basePlanPrice
  const periodEnd = formatDate(subscription?.currentPeriodEnd ?? null, locale)
  const latestPayment = center.latestPayment

  return (
    <Card className="settings-card billing-center-card" title={t('billing.settings.title')}>
      <div className="billing-center-card__facts">
        <div>
          <span>{t('billing.settings.access')}</span>
          <strong>{t(`billing.access.${center.effectiveAccess.mode}`)}</strong>
        </div>
        <div>
          <span>{t('billing.settings.plan')}</span>
          <strong>{subscription?.plan?.name ?? t('billing.settings.noPlan')}</strong>
        </div>
        <div>
          <span>{t('billing.settings.price')}</span>
          <strong>
            {basePrice
              ? formatMoneyMinor(basePrice.amountMinor, basePrice.currency, locale)
              : t('value.unknown')}
          </strong>
        </div>
        <div>
          <span>{t('billing.settings.periodEnd')}</span>
          <strong>{periodEnd ?? t('billing.settings.unknownDate')}</strong>
        </div>
      </div>

      <div className="billing-center-card__status">
        <span>{t('billing.settings.cancelState')}</span>
        <strong>
          {subscription?.cancelAtPeriodEnd
            ? t('billing.settings.cancelScheduled')
            : t('billing.settings.cancelNotScheduled')}
        </strong>
      </div>

      <div className="billing-center-card__status">
        <span>{t('billing.settings.latestPayment')}</span>
        <strong>
          {latestPayment
            ? `${t(`billing.payment.${latestPayment.status}`)} · ${formatMoneyMinor(
                latestPayment.amountMinor,
                latestPayment.currency,
                locale,
              )}`
            : t('billing.settings.noPayment')}
        </strong>
      </div>

      {center.openCheckout && (
        <div className="billing-center-card__checkout">
          <strong>{t('billing.settings.openCheckout')}</strong>
          <p>{t('billing.settings.openCheckoutHint')}</p>
          {center.openCheckout.confirmationUrl && (
            <div className="billing-center-card__url-block">
              <span>{t('billing.settings.confirmationUrl')}</span>
              <code tabIndex={0}>{center.openCheckout.confirmationUrl}</code>
            </div>
          )}
        </div>
      )}

      {(center.actions.canCancel || center.actions.canResume) && (
        <div className="billing-center-card__actions">
          {center.actions.canCancel && (
            <button
              type="button"
              className="aera-button aera-button--secondary"
              disabled={busy}
              onClick={() => cancel.mutate()}
            >
              {busy ? t('billing.settings.updating') : t('billing.settings.cancel')}
            </button>
          )}
          {center.actions.canResume && (
            <button
              type="button"
              className="aera-button aera-button--secondary"
              disabled={busy}
              onClick={() => resume.mutate()}
            >
              {busy ? t('billing.settings.updating') : t('billing.settings.resume')}
            </button>
          )}
        </div>
      )}

      {actionFailed && (
        <p className="form-error" role="alert">
          {t('billing.settings.actionFailed')}
        </p>
      )}
    </Card>
  )
}
