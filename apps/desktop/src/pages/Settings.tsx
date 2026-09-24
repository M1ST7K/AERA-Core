import { ApiError } from '@aera/api-client'
import { Card, useI18n } from '@aera/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { API_URL, api, disableAccount } from '../api'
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
  const [version, setVersion] = useState<string | null>(null)
  const [expected, setExpected] = useState(workspace.expectedBusinessSources ?? 1)
  const [error, setError] = useState<string | undefined>()
  const [saved, setSaved] = useState(false)
  const [disabling, setDisabling] = useState(false)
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
  const rows: Array<[string, string]> = [
    [t('settings.workspace'), workspace.name],
    [t('settings.currency'), workspace.baseCurrency],
    [t('settings.timezone'), workspace.timezone],
    [t('settings.role'), t(`role.${workspace.role}`)],
    [t('settings.api'), API_URL],
    [t('settings.version'), version ?? 'web'],
    [
      t('settings.session'),
      hasSecureStore() ? t('auth.persistence.desktop') : t('auth.persistence.browser'),
    ],
  ]
  return (
    <div className="page">
      <PageHeader title={t('settings.title')} />
      <Card>
        <table className="aera-table">
          <tbody>
            {rows.map(([k, v]) => (
              <tr key={k}>
                <td className="aera-muted">{k}</td>
                <td>{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {!workspace.isDemo && (
        <Card title={t('onboarding.expected')}>
          {workspace.role === 'owner' ? (
            <>
              <ExpectedSourcesPicker
                value={expected}
                max={workspace.maxBusinessSources}
                onChange={(n) => void saveExpected(n)}
              />
              <FieldError code={error} />
              {saved && <p className="aera-muted">{t('settings.saved')}</p>}
            </>
          ) : (
            <p>{workspace.expectedBusinessSources ?? '—'}</p>
          )}
          <p className="aera-muted note">{t('onboarding.expectedHint')}</p>
        </Card>
      )}
      <Card>
        <p className="note">{t('settings.security')}</p>
      </Card>
      {!workspace.isDemo && (
        <Card title={t('settings.accountDanger')}>
          <p className="aera-muted note">{t('settings.disableAccountHint')}</p>
          <button
            type="button"
            className="aera-button aera-button--secondary"
            disabled={disabling}
            onClick={() => {
              if (!window.confirm(t('settings.disableAccountConfirm'))) return
              setDisabling(true)
              void disableAccount().catch(() => setDisabling(false))
            }}
            data-testid="disable-account"
          >
            {t('settings.disableAccount')}
          </button>
        </Card>
      )}
    </div>
  )
}
