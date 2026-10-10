import { ApiError } from '@aera/api-client'
import { Card, Spinner, useI18n } from '@aera/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { api } from '../api'
import { PageHeader } from './common'
import { Field, FieldError } from './form'

export function SecuritySettingsPage() {
  const { t } = useI18n()
  const client = useQueryClient()
  const sessions = useQuery({
    queryKey: ['auth-sessions'],
    queryFn: () => api.sessions(),
    staleTime: 15_000,
  })
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [passwordError, setPasswordError] = useState<string>()
  const [passwordSaved, setPasswordSaved] = useState(false)
  const [changingPassword, setChangingPassword] = useState(false)
  const [sessionAction, setSessionAction] = useState<string | null>(null)
  const [sessionError, setSessionError] = useState(false)

  const changePassword = async (event: FormEvent) => {
    event.preventDefault()
    setPasswordError(undefined)
    setPasswordSaved(false)
    setChangingPassword(true)
    try {
      await api.changePassword({ currentPassword, newPassword })
      setCurrentPassword('')
      setNewPassword('')
      setPasswordSaved(true)
      await client.invalidateQueries({ queryKey: ['auth-sessions'] })
    } catch (error) {
      setPasswordError(
        error instanceof ApiError
          ? (error.fields['newPassword'] ?? error.fields['currentPassword'] ?? error.code)
          : 'errors.generic',
      )
    } finally {
      setChangingPassword(false)
    }
  }

  const revoke = async (sessionId: string) => {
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

  const revokeOthers = async () => {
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

  return (
    <div className="page settings-detail-page">
      <PageHeader title={t('settings.securityPage.title')} />
      <Card className="settings-detail-card" title={t('settings.securityPage.password')}>
        <form className="form settings-form" onSubmit={(event) => void changePassword(event)}>
          <Field label={t('settings.securityPage.currentPassword')}>
            <input
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
            />
          </Field>
          <Field label={t('settings.securityPage.newPassword')} error={passwordError}>
            <input
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
            />
          </Field>
          <div className="settings-form-actions">
            <button type="submit" className="aera-button" disabled={changingPassword}>
              {changingPassword ? t('app.loading') : t('settings.securityPage.changePassword')}
            </button>
            {passwordSaved && (
              <span className="settings-saved">{t('settings.securityPage.passwordSaved')}</span>
            )}
          </div>
        </form>
      </Card>

      <Card className="settings-detail-card" title={t('settings.sessionsTitle')}>
        <div className="settings-session-head">
          <p className="settings-card__lead">{t('settings.securityPage.sessionsHint')}</p>
          {(sessions.data?.sessions.length ?? 0) > 1 && (
            <button
              type="button"
              className="link-button"
              disabled={sessionAction !== null}
              onClick={() => void revokeOthers()}
            >
              {sessionAction === 'others' ? t('app.loading') : t('settings.sessionsRevokeOthers')}
            </button>
          )}
        </div>
        {sessions.isPending ? (
          <Spinner label={t('app.loading')} />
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
                    onClick={() => void revoke(session.id)}
                  >
                    {sessionAction === session.id ? t('app.loading') : t('settings.sessionsRevoke')}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {sessionError && <p className="form-error">{t('settings.sessionsActionFailed')}</p>}
      </Card>
    </div>
  )
}
