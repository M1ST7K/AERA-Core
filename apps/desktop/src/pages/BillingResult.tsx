import { Card, EmptyState, Spinner, useI18n } from '@aera/ui'
import { Link, useRouterState } from '@tanstack/react-router'
import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useBillingCheckoutStatus } from '../queries'
import { useWorkspace } from '../state'
import { PageHeader } from './common'

export function BillingResultPage() {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const canManageBilling = workspace.permissions.includes('billing.manage')
  const client = useQueryClient()
  const search = useRouterState({ select: (state) => state.location.search as Record<string, unknown> })
  const checkoutId = typeof search['checkoutId'] === 'string' ? search['checkoutId'] : null
  const checkout = useBillingCheckoutStatus(checkoutId, canManageBilling)
  let storedRedirectUrl: string | null = null
  if (checkoutId) {
    try {
      storedRedirectUrl = window.sessionStorage.getItem(`aera.billing.redirect.${checkoutId}`)
    } catch {
      storedRedirectUrl = null
    }
  }

  const status = checkout.data?.status
  const redirectUrl = checkout.data?.redirectUrl ?? storedRedirectUrl
  useEffect(() => {
    if (status === 'SUCCEEDED') {
      void Promise.all([
        client.invalidateQueries({ queryKey: ['billing-summary', workspace.id] }),
        client.invalidateQueries({ queryKey: ['billing-payments', workspace.id] }),
        client.invalidateQueries({ queryKey: ['entitlements', workspace.id] }),
        client.invalidateQueries({ queryKey: ['bootstrap'] }),
      ])
      if (checkoutId) {
        try {
          window.sessionStorage.removeItem(`aera.billing.redirect.${checkoutId}`)
        } catch {
          // Ephemeral convenience storage may be unavailable.
        }
      }
    }
  }, [checkoutId, client, status, workspace.id])

  if (!canManageBilling)
    return (
      <div className="page billing-page">
        <PageHeader title={t('billing.result.title')} />
        <Card>
          <EmptyState title={t('billing.ownerOnly')} />
        </Card>
      </div>
    )

  if (!checkoutId)
    return (
      <div className="page billing-page">
        <PageHeader title={t('billing.result.title')} />
        <Card>
          <EmptyState title={t('billing.result.missing')} />
        </Card>
      </div>
    )

  if (checkout.isPending || status === 'CREATED' || status === 'PROVIDER_PENDING')
    return (
      <div className="page billing-page billing-result-page">
        <PageHeader title={t('billing.result.title')} />
        <Card variant="premium" className="billing-result-card">
          <Spinner label={t('billing.result.checking')} />
          <p>{t('billing.result.waitWebhook')}</p>
          {redirectUrl && (
            <a href={redirectUrl} target="_blank" rel="noreferrer" className="aera-button">
              {t('billing.result.openPayment')}
            </a>
          )}
        </Card>
      </div>
    )

  if (checkout.isError)
    return (
      <div className="page billing-page">
        <PageHeader title={t('billing.result.title')} />
        <Card>
          <EmptyState
            title={t('billing.result.failedToCheck')}
            action={
              <button type="button" className="aera-button" onClick={() => void checkout.refetch()}>
                {t('app.retry')}
              </button>
            }
          />
        </Card>
      </div>
    )

  const succeeded = status === 'SUCCEEDED'
  return (
    <div className="page billing-page billing-result-page">
      <PageHeader title={t('billing.result.title')} />
      <Card variant="premium" className="billing-result-card">
        <div className={`billing-result-mark${succeeded ? ' is-success' : ' is-failed'}`}>
          {succeeded ? '✓' : '!'}
        </div>
        <h2>{succeeded ? t('billing.result.success') : t('billing.result.notCompleted')}</h2>
        <p>
          {succeeded ? t('billing.result.successBody') : t('billing.result.notCompletedBody')}
        </p>
        <div className="billing-result-actions">
          {!succeeded && redirectUrl && (
            <a href={redirectUrl} target="_blank" rel="noreferrer" className="aera-button">
              {t('billing.result.openPayment')}
            </a>
          )}
          <Link to="/settings/billing" className="aera-button aera-button--secondary">
            {t('billing.openCenter')}
          </Link>
        </div>
      </Card>
    </div>
  )
}
