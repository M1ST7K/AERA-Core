import { ApiError } from '@aera/api-client'
import type { RetentionPolicyDto } from '@aera/contracts'
import { RETENTION_DAY_OPTIONS, type RetentionDays } from '@aera/domain'
import { Card, useI18n } from '@aera/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { api, disableAccount } from '../api'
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
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  const apiHealth = useQuery({
    queryKey: ['api-health'],
    queryFn: () => api.health(),
    retry: 0,
    refetchInterval: 30_000,
  })
  const retention = useQuery({
    queryKey: ['retention-policy', workspace.id],
    queryFn: () => api.retentionPolicy(workspace.id),
    enabled: !workspace.isDemo && workspace.role === 'owner',
  })
  const [version, setVersion] = useState<string | null>(null)
  const [expected, setExpected] = useState(workspace.expectedBusinessSources ?? 1)
  const [error, setError] = useState<string | undefined>()
  const [saved, setSaved] = useState(false)
  const [disabling, setDisabling] = useState(false)
  const [disableConfirm, setDisableConfirm] = useState(false)
  const [disableError, setDisableError] = useState(false)
  const [privacyBusy, setPrivacyBusy] = useState(false)
  const [privacyDeleteConfirm, setPrivacyDeleteConfirm] = useState(false)
  const [privacyError, setPrivacyError] = useState(false)
  const [privacyDeleted, setPrivacyDeleted] = useState(false)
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
      await client.invalidateQueries({ queryKey: ['me'] })
      setSaved(true)
    } catch (e) {
      setError(
        e instanceof ApiError ? (e.fields['expectedBusinessSources'] ?? e.code) : 'errors.generic',
      )
    }
  }

  const saveRetention = async (
    field: 'rawEnvelopeDays' | 'canonicalRecordDays' | 'operationalSignalDays',
    value: RetentionDays,
  ) => {
    if (!retention.data || privacyBusy) return
    setPrivacyBusy(true)
    setPrivacyError(false)
    try {
      const current = retention.data
      const next: Pick<
        RetentionPolicyDto,
        'rawEnvelopeDays' | 'canonicalRecordDays' | 'operationalSignalDays'
      > = {
        rawEnvelopeDays: current.rawEnvelopeDays,
        canonicalRecordDays: current.canonicalRecordDays,
        operationalSignalDays: current.operationalSignalDays,
        [field]: value,
      }
      const savedPolicy = await api.updateRetentionPolicy(workspace.id, next)
      client.setQueryData(['retention-policy', workspace.id], savedPolicy)
    } catch {
      setPrivacyError(true)
    } finally {
      setPrivacyBusy(false)
    }
  }

  const exportPrivacy = async () => {
    setPrivacyBusy(true)
    setPrivacyError(false)
    try {
      const exported = await api.privacyExport(workspace.id)
      const blob = new Blob([JSON.stringify(exported, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `aera-privacy-export-${workspace.id}-${exported.generatedAt.slice(0, 10)}.json`
      document.body.append(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
    } catch {
      setPrivacyError(true)
    } finally {
      setPrivacyBusy(false)
    }
  }

  const deleteProviderData = async () => {
    setPrivacyBusy(true)
    setPrivacyError(false)
    setPrivacyDeleted(false)
    try {
      await api.deleteProviderData(workspace.id)
      await client.invalidateQueries()
      setPrivacyDeleted(true)
      setPrivacyDeleteConfirm(false)
    } catch {
      setPrivacyError(true)
      setPrivacyDeleteConfirm(false)
    } finally {
      setPrivacyBusy(false)
    }
  }

  const sessionText = hasSecureStore()
    ? t('auth.persistence.desktop')
    : t('auth.persistence.browser')
  const role = t(`role.${workspace.role}`)
  const workspaceMark = workspace.name.trim().charAt(0).toUpperCase() || 'A'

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
        <Card className="settings-card" title={t('settings.planTitle')}>
          {workspace.role === 'owner' ? (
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
          <p className="aera-muted note">{t('onboarding.expectedHint')}</p>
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

      {!workspace.isDemo && workspace.role === 'owner' && (
        <Card className="settings-card settings-privacy" title={t('settings.privacyTitle')}>
          <p className="settings-card__lead">{t('settings.privacyLead')}</p>
          {retention.isPending ? (
            <p className="aera-muted">{t('app.loading')}</p>
          ) : retention.isError || !retention.data ? (
            <p className="form-error" role="alert">
              {t('settings.privacyFailed')}
            </p>
          ) : (
            <div className="settings-privacy-grid">
              {(
                [
                  ['rawEnvelopeDays', 'settings.retentionRaw'],
                  ['canonicalRecordDays', 'settings.retentionCanonical'],
                  ['operationalSignalDays', 'settings.retentionOperational'],
                ] as const
              ).map(([field, label]) => (
                <label key={field}>
                  <span>{t(label)}</span>
                  <select
                    value={retention.data[field]}
                    disabled={privacyBusy}
                    onChange={(event) =>
                      void saveRetention(field, Number(event.target.value) as RetentionDays)
                    }
                  >
                    {RETENTION_DAY_OPTIONS.map((days) => (
                      <option key={days} value={days}>
                        {t('settings.retentionDays', { days })}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          )}
          <p className="aera-muted note">{t('settings.privacyAuditPreserved')}</p>
          <div className="settings-privacy-actions">
            <button
              type="button"
              className="aera-button aera-button--secondary"
              disabled={privacyBusy}
              onClick={() => void exportPrivacy()}
            >
              {t('settings.privacyExport')}
            </button>
            <button
              type="button"
              className="aera-button aera-button--danger"
              disabled={privacyBusy}
              onClick={() => {
                setPrivacyError(false)
                setPrivacyDeleteConfirm(true)
              }}
            >
              {t('settings.privacyDeleteData')}
            </button>
          </div>
          {privacyDeleted && <p className="settings-saved">{t('settings.privacyDeleted')}</p>}
          {privacyError && (
            <p className="form-error" role="alert">
              {t('settings.privacyFailed')}
            </p>
          )}
        </Card>
      )}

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
      {privacyDeleteConfirm && (
        <div className="overview-confirm-backdrop" role="presentation">
          <div
            className="overview-confirm"
            role="dialog"
            aria-modal="true"
            aria-labelledby="privacy-delete-title"
          >
            <h2 id="privacy-delete-title">{t('settings.privacyDeleteTitle')}</h2>
            <p>{t('settings.privacyDeleteBody')}</p>
            <div>
              <button
                type="button"
                className="aera-button aera-button--secondary"
                disabled={privacyBusy}
                onClick={() => setPrivacyDeleteConfirm(false)}
              >
                {t('overview.edit.cancel')}
              </button>
              <button
                type="button"
                className="aera-button aera-button--danger"
                disabled={privacyBusy}
                onClick={() => void deleteProviderData()}
              >
                {privacyBusy ? t('app.loading') : t('settings.privacyDeleteData')}
              </button>
            </div>
          </div>
        </div>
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
