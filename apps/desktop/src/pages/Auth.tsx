import { ApiError } from '@aera/api-client'
import { Card, useI18n } from '@aera/ui'
import { useQuery } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { api, login, openDemo, register, restoreSession, type SignedOutReason } from '../api'
import { hasSecureStore } from '../secure-store'
import { FieldError } from './form'

type Mode = 'login' | 'register'

export function AuthScreen({ reason }: { reason: SignedOutReason | null }) {
  const { t } = useI18n()
  const [mode, setMode] = useState<Mode>('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ApiError | null>(null)
  const config = useQuery({ queryKey: ['auth-config'], queryFn: () => api.authConfig(), retry: 0 })

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      if (mode === 'login') await login(email, password)
      else await register(email, password, displayName)
    } catch (e) {
      setError(e instanceof ApiError ? e : new ApiError(0, 'NETWORK', 'auth.networkError', null))
    } finally {
      setBusy(false)
      setPassword('')
    }
  }

  const fields = error?.fields ?? {}
  return (
    <div className="auth-screen">
      <div className="auth-brand">
        <span className="brand__mark">A</span>
        <div>
          <div className="auth-brand__name">{t('app.name')}</div>
          <div className="aera-muted">{t('app.tagline')}</div>
        </div>
      </div>
      <Card>
        {reason && (
          <div className={`auth-reason auth-reason--${reason}`} role="status">
            {t(`auth.reason.${reason}`)}
            {reason === 'unavailable' && (
              <button
                type="button"
                className="aera-button aera-button--secondary"
                onClick={() => void restoreSession()}
              >
                {t('app.retry')}
              </button>
            )}
          </div>
        )}
        <div className="auth-tabs" role="tablist">
          {(['login', 'register'] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              className={`auth-tab${mode === m ? ' is-active' : ''}`}
              onClick={() => {
                setMode(m)
                setError(null)
              }}
              disabled={m === 'register' && config.data?.registrationOpen === false}
            >
              {t(`auth.${m}`)}
            </button>
          ))}
        </div>
        <form className="form" onSubmit={(e) => void submit(e)}>
          {mode === 'register' && (
            <label className="field">
              <span>{t('auth.displayName')}</span>
              <input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                autoComplete="name"
                required
              />
              <FieldError code={fields['displayName']} />
            </label>
          )}
          <label className="field">
            <span>{t('auth.email')}</span>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="username"
              required
            />
            <FieldError code={fields['email']} />
          </label>
          <label className="field">
            <span>{t('auth.password')}</span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              minLength={mode === 'register' ? 10 : undefined}
              required
            />
            {mode === 'register' && <span className="hint">{t('auth.passwordHint')}</span>}
          </label>
          {error && (
            <div className="form-error" role="alert">
              {t(error.messageKey)}
            </div>
          )}
          <button type="submit" className="aera-button" disabled={busy}>
            {busy ? t('app.loading') : t(`auth.submit.${mode}`)}
          </button>
        </form>
        <p className="aera-muted note">
          {hasSecureStore() ? t('auth.persistence.desktop') : t('auth.persistence.browser')}
        </p>
        {config.data?.demoAvailable && (
          <button
            type="button"
            className="aera-button aera-button--secondary"
            onClick={() => void openDemo()}
          >
            {t('auth.openDemo')}
          </button>
        )}
      </Card>
    </div>
  )
}
