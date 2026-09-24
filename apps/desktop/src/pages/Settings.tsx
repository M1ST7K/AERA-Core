import { Card, useI18n } from '@aera/ui'
import { useEffect, useState } from 'react'
import { API_URL } from '../api'
import { useWorkspace } from '../state'
import { PageHeader } from './common'

async function appVersion(): Promise<string | null> {
  if (!('__TAURI_INTERNALS__' in window)) return null
  const { getVersion } = await import('@tauri-apps/api/app')
  return getVersion()
}

export function SettingsPage() {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const [version, setVersion] = useState<string | null>(null)
  useEffect(() => {
    void appVersion()
      .then(setVersion)
      .catch(() => setVersion(null))
  }, [])
  const rows: Array<[string, string]> = [
    [t('settings.workspace'), workspace.name],
    [t('settings.currency'), workspace.baseCurrency],
    [t('settings.timezone'), workspace.timezone],
    [t('settings.role'), t(`role.${workspace.role}`)],
    [t('settings.api'), API_URL],
    [t('settings.version'), version ?? 'web'],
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
      <Card>
        <p className="note">{t('settings.security')}</p>
      </Card>
    </div>
  )
}
