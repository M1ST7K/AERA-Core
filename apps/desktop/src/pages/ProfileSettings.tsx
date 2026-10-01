import { ApiError } from '@aera/api-client'
import { Card, Spinner, useI18n } from '@aera/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState, type FormEvent } from 'react'
import { api, updateSessionUser } from '../api'
import { PageHeader } from './common'
import { Field, FieldError } from './form'

export function ProfileSettingsPage() {
  const { t } = useI18n()
  const client = useQueryClient()
  const me = useQuery({ queryKey: ['me'], queryFn: () => api.me(), staleTime: 15_000 })
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  const [locale, setLocale] = useState('ru-RU')
  const [timezone, setTimezone] = useState('Europe/Moscow')
  const [profileErrors, setProfileErrors] = useState<Record<string, string>>({})
  const [profileSaved, setProfileSaved] = useState(false)
  const [savingProfile, setSavingProfile] = useState(false)
  const [email, setEmail] = useState('')
  const [emailError, setEmailError] = useState<string>()
  const [emailSent, setEmailSent] = useState(false)
  const [sendingEmail, setSendingEmail] = useState(false)

  useEffect(() => {
    if (!me.data) return
    const user = me.data.user
    setFirstName(user.firstName)
    setLastName(user.lastName ?? '')
    setLocale(user.locale)
    setTimezone(user.timezone)
    setEmail(user.email ?? '')
  }, [me.data])

  const saveProfile = async (event: FormEvent) => {
    event.preventDefault()
    setProfileSaved(false)
    setProfileErrors({})
    setSavingProfile(true)
    try {
      const user = await api.updateProfile({
        firstName,
        lastName: lastName.trim() ? lastName : null,
        locale,
        timezone,
      })
      updateSessionUser(user)
      await client.invalidateQueries({ queryKey: ['me'] })
      setProfileSaved(true)
    } catch (error) {
      if (error instanceof ApiError) setProfileErrors(error.fields)
      else setProfileErrors({ form: 'errors.generic' })
    } finally {
      setSavingProfile(false)
    }
  }

  const requestEmailChange = async (event: FormEvent) => {
    event.preventDefault()
    setEmailSent(false)
    setEmailError(undefined)
    setSendingEmail(true)
    try {
      await api.requestEmailChange({ email })
      setEmailSent(true)
    } catch (error) {
      setEmailError(
        error instanceof ApiError ? (error.fields['email'] ?? error.code) : 'errors.generic',
      )
    } finally {
      setSendingEmail(false)
    }
  }

  if (me.isPending) return <Spinner label={t('app.loading')} />

  return (
    <div className="page settings-detail-page">
      <PageHeader title={t('settings.profile.title')} />
      <Card className="settings-detail-card" title={t('settings.profile.identity')}>
        <form className="form settings-form" onSubmit={(event) => void saveProfile(event)}>
          <div className="form-row">
            <Field label={t('settings.profile.firstName')} error={profileErrors['firstName']}>
              <input value={firstName} onChange={(event) => setFirstName(event.target.value)} />
            </Field>
            <Field label={t('settings.profile.lastName')} error={profileErrors['lastName']}>
              <input value={lastName} onChange={(event) => setLastName(event.target.value)} />
            </Field>
          </div>
          <div className="form-row">
            <Field label={t('settings.profile.locale')} error={profileErrors['locale']}>
              <input value={locale} onChange={(event) => setLocale(event.target.value)} />
            </Field>
            <Field label={t('settings.profile.timezone')} error={profileErrors['timezone']}>
              <input value={timezone} onChange={(event) => setTimezone(event.target.value)} />
            </Field>
          </div>
          <FieldError code={profileErrors['form']} />
          <div className="settings-form-actions">
            <button type="submit" className="aera-button" disabled={savingProfile}>
              {savingProfile ? t('app.loading') : t('settings.save')}
            </button>
            {profileSaved && <span className="settings-saved">{t('settings.saved')}</span>}
          </div>
        </form>
      </Card>

      <Card className="settings-detail-card" title={t('settings.profile.email')}>
        <p className="settings-card__lead">{t('settings.profile.emailHint')}</p>
        <form className="form settings-form" onSubmit={(event) => void requestEmailChange(event)}>
          <Field label={t('settings.profile.newEmail')} error={emailError}>
            <input
              type="email"
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </Field>
          <div className="settings-form-actions">
            <button
              type="submit"
              className="aera-button aera-button--secondary"
              disabled={sendingEmail}
            >
              {sendingEmail ? t('app.loading') : t('settings.profile.changeEmail')}
            </button>
            {emailSent && <span className="settings-saved">{t('settings.profile.emailSent')}</span>}
          </div>
        </form>
      </Card>
    </div>
  )
}
