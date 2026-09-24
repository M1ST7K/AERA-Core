import { ApiError } from '@aera/api-client'
import { Card, useI18n } from '@aera/ui'
import { useState, type FormEvent } from 'react'
import { api, logout } from '../api'
import { Field, FieldError } from './form'

const CURRENCIES = ['RUB', 'KZT', 'BYN', 'UZS', 'USD', 'EUR']
const TIMEZONES = [
  'Europe/Moscow',
  'Europe/Kaliningrad',
  'Europe/Samara',
  'Asia/Yekaterinburg',
  'Asia/Novosibirsk',
  'Asia/Vladivostok',
  'Asia/Almaty',
  'Europe/Minsk',
  'UTC',
]

export function ExpectedSourcesPicker({
  value,
  max,
  onChange,
}: {
  value: number
  max: number
  onChange: (n: number) => void
}) {
  const { t } = useI18n()
  return (
    <div className="choice-row" role="radiogroup">
      {Array.from({ length: max }, (_, i) => i + 1).map((n) => (
        <button
          key={n}
          type="button"
          role="radio"
          aria-checked={value === n}
          className={`choice${value === n ? ' is-selected' : ''}`}
          onClick={() => onChange(n)}
        >
          <strong>{n}</strong>
          <span className="aera-muted">{t(`onboarding.sources.${n}`)}</span>
        </button>
      ))}
    </div>
  )
}

export function CreateWorkspaceScreen({ onCreated }: { onCreated: () => void }) {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [currency, setCurrency] = useState('RUB')
  const [timezone, setTimezone] = useState('Europe/Moscow')
  const [expected, setExpected] = useState(1)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ApiError | null>(null)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await api.createWorkspace({
        name,
        baseCurrency: currency,
        timezone,
        expectedBusinessSources: expected,
      })
      onCreated()
    } catch (e) {
      setError(e instanceof ApiError ? e : null)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="auth-screen">
      <Card title={t('onboarding.title')}>
        <p className="aera-muted">{t('onboarding.body')}</p>
        <form className="form" onSubmit={(e) => void submit(e)}>
          <Field label={t('onboarding.name')} error={error?.fields['name']}>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              maxLength={120}
            />
          </Field>
          <div className="form-row">
            <Field label={t('settings.currency')} error={error?.fields['baseCurrency']}>
              <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
                {CURRENCIES.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </Field>
            <Field label={t('settings.timezone')} error={error?.fields['timezone']}>
              <select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
                {TIMEZONES.map((z) => (
                  <option key={z}>{z}</option>
                ))}
              </select>
            </Field>
          </div>
          <div className="field">
            <span>{t('onboarding.expected')}</span>
            <ExpectedSourcesPicker value={expected} max={3} onChange={setExpected} />
            <span className="hint">{t('onboarding.expectedHint')}</span>
            <FieldError code={error?.fields['expectedBusinessSources']} />
          </div>
          {error && !Object.keys(error.fields).length && (
            <div className="form-error">{t(error.messageKey)}</div>
          )}
          <div className="row-gap">
            <button type="submit" className="aera-button" disabled={busy}>
              {t('onboarding.create')}
            </button>
            <button
              type="button"
              className="aera-button aera-button--secondary"
              onClick={() => void logout()}
            >
              {t('auth.logout')}
            </button>
          </div>
        </form>
      </Card>
    </div>
  )
}
