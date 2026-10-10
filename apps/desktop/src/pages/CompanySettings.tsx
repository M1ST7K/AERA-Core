import { ApiError } from '@aera/api-client'
import { Card, useI18n } from '@aera/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState, type FormEvent } from 'react'
import { api } from '../api'
import { useWorkspace } from '../state'
import { PageHeader } from './common'
import { Field, FieldError } from './form'

export function CompanySettingsPage() {
  const { t } = useI18n()
  const client = useQueryClient()
  const { workspace, updateWorkspaceSummary } = useWorkspace()
  const canEdit = workspace.permissions.includes('workspace.update')
  const [name, setName] = useState(workspace.name)
  const [baseCurrency, setBaseCurrency] = useState(workspace.baseCurrency)
  const [timezone, setTimezone] = useState(workspace.timezone)
  const [locale, setLocale] = useState(workspace.locale)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setName(workspace.name)
    setBaseCurrency(workspace.baseCurrency)
    setTimezone(workspace.timezone)
    setLocale(workspace.locale)
  }, [workspace.id, workspace.name, workspace.baseCurrency, workspace.timezone, workspace.locale])

  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (!canEdit) return
    setErrors({})
    setSaved(false)
    setSaving(true)
    try {
      const next = await api.updateWorkspace(workspace.id, {
        name,
        baseCurrency,
        timezone,
        locale,
      })
      updateWorkspaceSummary(next)
      await Promise.all([
        client.invalidateQueries({ queryKey: ['me'] }),
        client.invalidateQueries({ queryKey: ['bootstrap'] }),
      ])
      setSaved(true)
    } catch (error) {
      if (error instanceof ApiError) setErrors(error.fields)
      else setErrors({ form: 'errors.generic' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="page settings-detail-page">
      <PageHeader title={t('settings.company.title')} />
      <Card className="settings-detail-card" title={t('settings.company.workspace')}>
        {!canEdit && <p className="settings-permission-note">{t('settings.company.readOnly')}</p>}
        <form className="form settings-form" onSubmit={(event) => void save(event)}>
          <Field label={t('settings.company.name')} error={errors['name']}>
            <input
              disabled={!canEdit}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <div className="form-row">
            <Field label={t('settings.currency')} error={errors['baseCurrency']}>
              <input
                disabled={!canEdit}
                value={baseCurrency}
                onChange={(event) => setBaseCurrency(event.target.value.toUpperCase())}
              />
            </Field>
            <Field label={t('settings.timezone')} error={errors['timezone']}>
              <input
                disabled={!canEdit}
                value={timezone}
                onChange={(event) => setTimezone(event.target.value)}
              />
            </Field>
          </div>
          <Field label={t('settings.profile.locale')} error={errors['locale']}>
            <input
              disabled={!canEdit}
              value={locale}
              onChange={(event) => setLocale(event.target.value)}
            />
          </Field>
          <FieldError code={errors['form']} />
          {canEdit && (
            <div className="settings-form-actions">
              <button type="submit" className="aera-button" disabled={saving}>
                {saving ? t('app.loading') : t('settings.save')}
              </button>
              {saved && <span className="settings-saved">{t('settings.saved')}</span>}
            </div>
          )}
        </form>
      </Card>
    </div>
  )
}
