import { ApiError } from '@aera/api-client'
import { Button, Card, Input, useI18n } from '@aera/ui'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  api,
  checkEmailVerification,
  login,
  loginWithBrowser,
  logout,
  openDemo,
  register,
  requestPasswordReset,
  resendEmailVerification,
  restoreSession,
  type SignedOutReason,
} from '../api'
import { hasSecureStore } from '../secure-store'
import { FieldError } from './form'

type Mode = 'login' | 'register' | 'forgot'

export function AuthScreen({ reason }: { reason: SignedOutReason | null }) {
  const { t } = useI18n()
  // Official Desktop builds must never fall back to password entry inside the WebView if the
  // native bridge is unavailable. They fail closed on the browser-PKCE path instead.
  const nativeDesktop = import.meta.env.VITE_AERA_RELEASE === '1' || hasSecureStore()
  const [mode, setMode] = useState<Mode>('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [resetRequested, setResetRequested] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ApiError | null>(null)
  const autoDemoStarted = useRef(false)
  const config = useQuery({ queryKey: ['auth-config'], queryFn: () => api.authConfig(), retry: 0 })

  useEffect(() => {
    if (
      import.meta.env.VITE_AERA_AUTO_DEMO !== '1' ||
      !config.data?.demoAvailable ||
      autoDemoStarted.current
    )
      return
    autoDemoStarted.current = true
    setBusy(true)
    void openDemo()
      .catch((cause) => {
        autoDemoStarted.current = false
        setError(
          cause instanceof ApiError ? cause : new ApiError(0, 'NETWORK', 'auth.networkError', null),
        )
      })
      .finally(() => setBusy(false))
  }, [config.data?.demoAvailable])

  const browserLogin = async () => {
    setBusy(true)
    setError(null)
    try {
      await loginWithBrowser()
    } catch (cause) {
      setError(
        cause instanceof ApiError ? cause : new ApiError(0, 'NETWORK', 'auth.networkError', null),
      )
    } finally {
      setBusy(false)
    }
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      if (mode === 'login') await login(email, password)
      else if (mode === 'register') await register(email, password, displayName)
      else {
        await requestPasswordReset(email)
        setResetRequested(true)
      }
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
        <span className="brand__mark" aria-hidden="true">
          <i className="brand__diamond brand__diamond--a" />
          <i className="brand__diamond brand__diamond--b" />
        </span>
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
              <Button type="button" variant="secondary" onClick={() => void restoreSession()}>
                {t('app.retry')}
              </Button>
            )}
          </div>
        )}

        {nativeDesktop ? (
          <div className="form">
            <div>
              <strong>{t('auth.login')}</strong>
              <p className="aera-muted auth-reset-note">
                Вход откроется в системном браузере. Пароль никогда не вводится и не хранится в
                приложении AERA Desktop.
              </p>
            </div>
            {error && (
              <div className="form-error" role="alert">
                {t(error.messageKey)}
              </div>
            )}
            <Button type="button" onClick={() => void browserLogin()} disabled={busy}>
              {busy ? t('app.loading') : 'Войти через браузер'}
            </Button>
            <p className="aera-muted note">{t('auth.persistence.desktop')}</p>
          </div>
        ) : (
          <>
            {mode === 'forgot' ? (
              <div className="auth-reset-head">
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    setMode('login')
                    setResetRequested(false)
                    setError(null)
                  }}
                >
                  {t('auth.reset.back')}
                </button>
                <strong>{t('auth.reset.title')}</strong>
              </div>
            ) : (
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
                      setResetRequested(false)
                      setError(null)
                    }}
                    disabled={m === 'register' && config.data?.registrationOpen === false}
                  >
                    {t(`auth.${m}`)}
                  </button>
                ))}
              </div>
            )}
            <form className="form" onSubmit={(e) => void submit(e)}>
              {mode === 'register' && (
                <label className="field">
                  <span>{t('auth.displayName')}</span>
                  <Input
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
              {mode !== 'forgot' && (
                <div className="field">
                  <label className="field-label" htmlFor="auth-password">
                    {t('auth.password')}
                  </label>
                  <div className="password-control">
                    <input
                      id="auth-password"
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                      minLength={mode === 'register' ? 10 : undefined}
                      required
                    />
                    <button
                      type="button"
                      className="password-control__toggle"
                      aria-label={showPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                      aria-pressed={showPassword}
                      onClick={() => setShowPassword((value) => !value)}
                    >
                      {showPassword ? (
                        <svg viewBox="0 0 24 24" aria-hidden="true">
                          <path d="m3 3 18 18" />
                          <path d="M10.6 10.6a2 2 0 0 0 2.8 2.8" />
                          <path d="M9.5 4.4A10.8 10.8 0 0 1 12 4c5.4 0 9 5.2 9 8a8.8 8.8 0 0 1-2 3.5" />
                          <path d="M6.1 6.1C4.1 7.5 3 10 3 12c0 2.8 3.6 8 9 8 1.4 0 2.7-.3 3.8-.9" />
                        </svg>
                      ) : (
                        <svg viewBox="0 0 24 24" aria-hidden="true">
                          <path d="M3 12s3.5-8 9-8 9 8 9 8-3.5 8-9 8-9-8-9-8Z" />
                          <circle cx="12" cy="12" r="2.5" />
                        </svg>
                      )}
                    </button>
                  </div>
                  {mode === 'register' && <span className="hint">{t('auth.passwordHint')}</span>}
                  {mode === 'login' && (
                    <button
                      type="button"
                      className="link-button auth-forgot-link"
                      onClick={() => {
                        setMode('forgot')
                        setResetRequested(false)
                        setError(null)
                        setPassword('')
                      }}
                    >
                      {t('auth.forgotPassword')}
                    </button>
                  )}
                </div>
              )}
              {mode === 'forgot' && (
                <p className="aera-muted auth-reset-note">{t('auth.reset.body')}</p>
              )}
              {resetRequested && (
                <div className="auth-reason" role="status">
                  {t('auth.reset.accepted')}
                </div>
              )}
              {error && (
                <div className="form-error" role="alert">
                  {t(error.messageKey)}
                </div>
              )}
              <button type="submit" className="aera-button" disabled={busy || resetRequested}>
                {busy
                  ? t('app.loading')
                  : mode === 'forgot'
                    ? t('auth.reset.request')
                    : t(`auth.submit.${mode}`)}
              </button>
            </form>
            <p className="aera-muted note">{t('auth.persistence.browser')}</p>
          </>
        )}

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

export function VerificationRequiredScreen({ email }: { email: string | null }) {
  const { t } = useI18n()
  const [busy, setBusy] = useState<'check' | 'resend' | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<ApiError | null>(null)

  const check = async () => {
    setBusy('check')
    setNotice(null)
    setError(null)
    try {
      if (!(await checkEmailVerification())) setNotice(t('auth.verify.stillPending'))
    } catch (cause) {
      setError(
        cause instanceof ApiError ? cause : new ApiError(0, 'NETWORK', 'auth.networkError', null),
      )
    } finally {
      setBusy(null)
    }
  }

  const resend = async () => {
    setBusy('resend')
    setNotice(null)
    setError(null)
    try {
      await resendEmailVerification()
      setNotice(t('auth.verify.resendAccepted'))
    } catch (cause) {
      setError(
        cause instanceof ApiError ? cause : new ApiError(0, 'NETWORK', 'auth.networkError', null),
      )
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="auth-screen">
      <div className="auth-brand">
        <span className="brand__mark" aria-hidden="true">
          <i className="brand__diamond brand__diamond--a" />
          <i className="brand__diamond brand__diamond--b" />
        </span>
        <div>
          <div className="auth-brand__name">{t('app.name')}</div>
          <div className="aera-muted">{t('app.tagline')}</div>
        </div>
      </div>
      <Card>
        <div className="form">
          <div>
            <strong>{t('auth.verify.title')}</strong>
            <p className="aera-muted">
              {t('auth.verify.body', { email: email ?? t('auth.verify.emailFallback') })}
            </p>
          </div>
          {notice && (
            <div className="auth-reason" role="status">
              {notice}
            </div>
          )}
          {error && (
            <div className="form-error" role="alert">
              {t(error.messageKey)}
            </div>
          )}
          <Button type="button" onClick={() => void check()} disabled={busy !== null}>
            {busy === 'check' ? t('app.loading') : t('auth.verify.check')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => void resend()}
            disabled={busy !== null}
          >
            {busy === 'resend' ? t('app.loading') : t('auth.verify.resend')}
          </Button>
          <Button type="button" variant="secondary" onClick={() => void logout()}>
            {t('auth.logout')}
          </Button>
        </div>
      </Card>
    </div>
  )
}
