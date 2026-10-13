import { ApiError } from '@aera/api-client'
import { Card, useI18n } from '@aera/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { api, disableAccount } from '../api'
import {
  accessModeMessageKey,
  accessSourceMessageKey,
  formatCommercialDate,
  subscriptionStatusMessageKey,
} from '../commercial-projection'
import { useBillingCenter, useWorkspaceEntitlements } from '../queries'
import { hasSecureStore } from '../secure-store'
import { useWorkspace } from '../state'
import { PageHeader } from './common'
import { ExpectedSourcesPicker } from './CreateWorkspace'
import { FieldError } from './form'

async function appVersion(): Promise<string | null> {
  if (!('__TAURI_INTERNALS__' in window)) return null
  const { getVersion } = await import('@tauri-apps/api/app')
  return getVersion()
}

export function SettingsPage() {
  const { t, locale } = useI18n()
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  const canUpdateWorkspace = workspace.permissions.includes('workspace.update')
  const canManageBilling = workspace.permissions.includes('billing.manage')
  const entitlements = useWorkspaceEntitlements()
  const billing = useBillingCenter()
  const apiHealth = useQuery({
    queryKey: ['api-health'],
    queryFn: () => api.health(),
    retry: 0,
    refetchInterval: 30_000,
  })
  const [version, setVersion] = useState<string | null>(null)
  const [expected, setExpected] = useState(workspace.expectedBusinessSources ?? 1)
  const [error, setError] = useState<string | undefined>()
  const [saved, setSaved] = useState(false)
  const [disabling, setDisabling] = useState(false)
  const [disableConfirm, setDisableConfirm] = useState(false)
  const [disableError, setDisableError] = useState(false)
  useEffect(() => {
    void appVersion()
      .then(setVersion)
      .catch(() => setVersion(null))
  }, [])

  const saveExpected = async (n: number) => {
    setExpected(n)
    setSaved(false)
    setError(undefined)
    try {
      await api.updateWorkspace(workspace.id, { expectedBusinessSources: n })
      await client.invalidateQueries({ queryKey: ['bootstrap'] })
      setSaved(true)
    } catch (e) {
      setError(
        e instanceof ApiError ? (e.fields['expectedBusinessSources'] ?? e.code) : 'errors.generic',
      )
    }
  }

  const sessionText = hasSecureStore()
    ? t('auth.persistence.desktop')
    : t('auth.persistence.browser')
  const role = t(`role.${workspace.role}`)
  const workspaceMark = workspace.name.trim().charAt(0).toUpperCase() || 'A'
  const effectiveAccess = entitlements.data?.effectiveAccess
  const accessUntil = formatCommercialDate(effectiveAccess?.effectiveUntil ?? null, locale)
  const paidUntil = formatCommercialDate(
    billing.data?.subscription?.currentPeriodEnd ?? null,
    locale,
  )

  return (
    <div className="page settings-page">
      <PageHeader title={t('settings.title')} />
      <Card variant="premium" className="settings-hero">
        <div className="settings-hero__top">
          <div className="settings-workspace-mark" aria-hidden="true">
            {workspaceMark}
          </div>
          <div className="settings-hero__identity">
            <div className="settings-eyebrow">{t('settings.workspace')}</div>
            <h2>{workspace.name}</h2>
            <p>{role}</p>
          </div>
          {workspace.isDemo && <span className="settings-demo-pill">{t('workspace.demo')}</span>}
        </div>
        <dl className="settings-facts">
          <div>
            <dt>{t('settings.currency')}</dt>
            <dd>{workspace.baseCurrency}</dd>
          </div>
          <div>
            <dt>{t('settings.timezone')}</dt>
            <dd>{workspace.timezone}</dd>
          </div>
          <div>
            <dt>{t('settings.sourceLimit')}</dt>
            <dd>{workspace.maxBusinessSources}</dd>
          </div>
        </dl>
      </Card>

      {!workspace.isDemo && (
        <Card className="settings-card" title={t('settings.commercialTitle')}>
          {entitlements.isPending ? (
            <p className="aera-muted note">{t('app.loading')}</p>
          ) : entitlements.isError || !effectiveAccess ? (
            <p className="form-error" role="alert">
              {t('settings.commercialUnavailable')}
            </p>
          ) : (
            <dl className="settings-facts">
              <div>
                <dt>{t('settings.accessLabel')}</dt>
                <dd>{t(accessModeMessageKey(effectiveAccess.mode))}</dd>
              </div>
              <div>
                <dt>{t('settings.accessSourceLabel')}</dt>
                <dd>{t(accessSourceMessageKey(effectiveAccess.source))}</dd>
              </div>
              <div>
                <dt>{t('settings.billingStatus')}</dt>
                <dd>{t(subscriptionStatusMessageKey(effectiveAccess.subscriptionStatus))}</dd>
              </div>
              <div>
                <dt>{t('settings.accessUntil')}</dt>
                <dd>{accessUntil ?? t('value.unknown')}</dd>
              </div>
            </dl>
          )}

          {canManageBilling && (
            <div className="settings-commercial-owner">
              {billing.isPending ? (
                <p className="aera-muted note">{t('app.loading')}</p>
              ) : billing.isError || !billing.data ? (
                <p className="form-error" role="alert">
                  {t('settings.billingUnavailable')}
                </p>
              ) : (
                <dl className="settings-facts">
                  <div>
                    <dt>{t('settings.billingPlan')}</dt>
                    <dd>{billing.data.subscription?.plan?.name ?? t('settings.billingNoPlan')}</dd>
                  </div>
                  <div>
                    <dt>{t('settings.billingPeriodEnd')}</dt>
                    <dd>{paidUntil ?? t('value.unknown')}</dd>
                  </div>
                </dl>
              )}
            </div>
          )}
        </Card>
      )}

      {!workspace.isDemo && (
        <Card className="settings-card" title={t('settings.sourcePlanningTitle')}>
          {canUpdateWorkspace ? (
            <>
              <ExpectedSourcesPicker
                value={expected}
                max={workspace.maxBusinessSources}
                onChange={(n) => void saveExpected(n)}
              />
              <FieldError code={error} />
              {saved && <p className="settings-saved">{t('settings.saved')}</p>}
            </>
          ) : (
            <div className="settings-readonly-value">
              {workspace.expectedBusinessSources ?? '—'}
            </div>
          )}
          <p className="aera-muted note">{t('settings.sourcePlanningHint')}</p>
        </Card>
      )}

      <div className="settings-grid">
        <Card className="settings-card settings-card--security" title={t('settings.securityTitle')}>
          <p className="settings-card__lead">{t('settings.security')}</p>
          <div className="settings-security-item">
            <span className="settings-security-dot" aria-hidden="true" />
            <div>
              <strong>{t('settings.session')}</strong>
              <p>{sessionText}</p>
            </div>
          </div>
        </Card>

        <Card className="settings-card" title={t('settings.appTitle')}>
          <dl className="settings-tech-list">
            <div>
              <dt>{t('settings.apiConnection')}</dt>
              <dd className="settings-connection-state">
                <span
                  className={`settings-security-dot${apiHealth.isError ? ' is-danger' : ''}`}
                  aria-hidden="true"
                />
                {apiHealth.isPending
                  ? t('app.loading')
                  : apiHealth.isError
                    ? t('settings.apiUnavailable')
                    : t('settings.apiAvailable')}
              </dd>
            </div>
            <div>
              <dt>{t('settings.version')}</dt>
              <dd>{version ?? t('settings.browserClient')}</dd>
            </div>
          </dl>
        </Card>
      </div>

      {!workspace.isDemo && (
        <Card className="settings-card settings-danger" title={t('settings.accountDanger')}>
          <div className="settings-danger__copy">
            <strong>{t('settings.disableAccount')}</strong>
            <p>{t('settings.disableAccountHint')}</p>
          </div>
          <button
            type="button"
            className="aera-button aera-button--danger"
            disabled={disabling}
            onClick={() => {
              setDisableError(false)
              setDisableConfirm(true)
            }}
            data-testid="disable-account"
          >
            {t('settings.disableAccount')}
          </button>
          {disableError && (
            <p className="form-error" role="alert">
              {t('settings.disableAccountFailed')}
            </p>
          )}
        </Card>
      )}
      {disableConfirm && (
        <div className="overview-confirm-backdrop" role="presentation">
          <div
            className="overview-confirm"
            role="dialog"
            aria-modal="true"
            aria-labelledby="disable-account-title"
          >
            <h2 id="disable-account-title">{t('settings.disableAccount')}</h2>
            <p>{t('settings.disableAccountConfirm')}</p>
            <div>
              <button
                type="button"
                className="aera-button aera-button--secondary"
                disabled={disabling}
                onClick={() => setDisableConfirm(false)}
              >
                {t('overview.edit.cancel')}
              </button>
              <button
                type="button"
                className="aera-button aera-button--danger"
                disabled={disabling}
                onClick={() => {
                  setDisabling(true)
                  void disableAccount().catch(() => {
                    setDisabling(false)
                    setDisableConfirm(false)
                    setDisableError(true)
                  })
                }}
              >
                {disabling ? t('app.loading') : t('settings.disableAccount')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
