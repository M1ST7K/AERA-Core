import { ApiError } from '@aera/api-client'
import { Card, useI18n } from '@aera/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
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
  const sessions = useQuery({
    queryKey: ['auth-sessions'],
    queryFn: () => api.sessions(),
    retry: 0,
    staleTime: 15_000,
  })
  const [version, setVersion] = useState<string | null>(null)
  const [expected, setExpected] = useState(workspace.expectedBusinessSources ?? 1)
  const [error, setError] = useState<string | undefined>()
  const [saved, setSaved] = useState(false)
  const [disabling, setDisabling] = useState(false)
  const [disableConfirm, setDisableConfirm] = useState(false)
  const [disableError, setDisableError] = useState(false)
  const [sessionAction, setSessionAction] = useState<string | null>(null)
  const [sessionError, setSessionError] = useState(false)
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

  const revokeSession = async (sessionId: string) => {
    setSessionAction(sessionId)
    setSessionError(false)
    try {
      await api.revokeSession(sessionId)
      await client.invalidateQueries({ queryKey: ['auth-sessions'] })
    } catch {
      setSessionError(true)
    } finally {
      setSessionAction(null)
    }
  }

  const revokeOtherSessions = async () => {
    setSessionAction('others')
    setSessionError(false)
    try {
      await api.revokeOtherSessions()
      await client.invalidateQueries({ queryKey: ['auth-sessions'] })
    } catch {
      setSessionError(true)
    } finally {
      setSessionAction(null)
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
        <div className="settings-nav-grid">
          <Link to="/settings/profile" className="settings-nav-card">
            <strong>{t('settings.profile.title')}</strong>
            <span>{t('settings.profile.navHint')}</span>
          </Link>
          <Link to="/settings/security" className="settings-nav-card">
            <strong>{t('settings.securityPage.title')}</strong>
            <span>{t('settings.securityPage.navHint')}</span>
          </Link>
          <Link to="/settings/company" className="settings-nav-card">
            <strong>{t('settings.company.title')}</strong>
            <span>{t('settings.company.navHint')}</span>
          </Link>
          <Link to="/settings/team" className="settings-nav-card">
            <strong>{t('settings.team.title')}</strong>
            <span>{t('settings.team.navHint')}</span>
          </Link>
        </div>
      )}

      {!workspace.isDemo && workspace.permissions.includes('billing.manage') && (
        <Card className="settings-card settings-billing-entry" title={t('billing.center.title')}>
          <div className="settings-billing-entry__copy">
            <strong>{t('billing.settingsEntry.title')}</strong>
            <p>{t('billing.settingsEntry.body')}</p>
          </div>
          <Link to="/settings/billing" className="aera-button aera-button--secondary">
            {t('billing.openCenter')}
          </Link>
        </Card>
      )}

      {!workspace.isDemo && (
        <Card className="settings-card" title={t('settings.planTitle')}>
          {workspace.permissions.includes('workspace.update') ? (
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
          <div className="settings-session-head">
            <strong>{t('settings.sessionsTitle')}</strong>
            {(sessions.data?.sessions.length ?? 0) > 1 && (
              <button
                type="button"
                className="link-button"
                disabled={sessionAction !== null}
                onClick={() => void revokeOtherSessions()}
              >
                {sessionAction === 'others' ? t('app.loading') : t('settings.sessionsRevokeOthers')}
              </button>
            )}
          </div>
          {sessions.isPending ? (
            <p className="aera-muted">{t('app.loading')}</p>
          ) : sessions.isError ? (
            <p className="form-error">{t('settings.sessionsLoadFailed')}</p>
          ) : (
            <div className="settings-session-list">
              {sessions.data.sessions.map((session) => (
                <div className="settings-session-row" key={session.id}>
                  <div className="settings-session-copy">
                    <div className="settings-session-title">
                      <strong>{session.client}</strong>
                      {session.current && (
                        <span className="settings-session-current">
                          {t('settings.sessionsCurrent')}
                        </span>
                      )}
                    </div>
                    <span>{session.userAgent || t('settings.sessionsUnknownClient')}</span>
                    <span>
                      {t('settings.sessionsLastActive', {
                        at: new Date(session.lastUsedAt).toLocaleString('ru-RU'),
                      })}
                    </span>
                  </div>
                  {!session.current && (
                    <button
                      type="button"
                      className="link-button link-button--danger"
                      disabled={sessionAction !== null}
                      onClick={() => void revokeSession(session.id)}
                    >
                      {sessionAction === session.id
                        ? t('app.loading')
                        : t('settings.sessionsRevoke')}
                    </button>
                  )}
                </div>
              ))}
              {sessions.data.sessions.length === 0 && (
                <p className="aera-muted">{t('settings.sessionsEmpty')}</p>
              )}
            </div>
          )}
          {sessionError && <p className="form-error">{t('settings.sessionsActionFailed')}</p>}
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
