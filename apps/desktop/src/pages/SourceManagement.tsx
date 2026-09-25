import { ApiError } from '@aera/api-client'
import type {
  ConnectionDetailDto,
  RestAuthDto,
  RestResourceDto,
  RestSecretsDto,
} from '@aera/contracts'
import { Card, useI18n } from '@aera/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { api } from '../api'
import { useWorkspace } from '../state'

type Source = NonNullable<ConnectionDetailDto['source']>
type Connection = ConnectionDetailDto['connection']

function jsonObject(text: string): Record<string, string> | null {
  try {
    const value: unknown = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, string>
  } catch {
    // reported by the caller
  }
  return null
}
function jsonResources(text: string): RestResourceDto[] | null {
  try {
    const value: unknown = JSON.parse(text)
    if (Array.isArray(value)) return value as RestResourceDto[]
  } catch {
    // reported by the caller
  }
  return null
}

function authValue(kind: RestAuthDto['kind'], headerName: string): RestAuthDto {
  return kind === 'api_key_header' ? { kind, headerName } : { kind }
}

function hasSecretInput(kind: RestAuthDto['kind'], value: RestSecretsDto): boolean {
  if (kind === 'bearer') return !!value.token
  if (kind === 'api_key_header') return !!value.apiKey
  return !!value.username || !!value.password
}

export function SourceManagement({
  connection,
  source,
}: {
  connection: Connection
  source: Source
}) {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  const navigate = useNavigate()
  const [displayName, setDisplayName] = useState(connection.displayName)
  const [baseUrl, setBaseUrl] = useState(source.baseUrl)
  const [authKind, setAuthKind] = useState<RestAuthDto['kind']>(source.authKind)
  const [headerName, setHeaderName] = useState(source.headerName ?? 'X-Api-Key')
  const [resourcesText, setResourcesText] = useState(() =>
    JSON.stringify(source.resources, null, 2),
  )
  const [headersText, setHeadersText] = useState('')
  const [secrets, setSecrets] = useState<RestSecretsDto>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  const refresh = async () => {
    await client.invalidateQueries({ queryKey: ['connection', workspace.id, connection.id] })
    await client.invalidateQueries({ queryKey: ['connections', workspace.id] })
  }

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      await action()
    } catch (e) {
      setError(e instanceof ApiError ? e.messageKey : 'errors.generic')
    } finally {
      setBusy(false)
    }
  }

  const saveConfig = () =>
    run(async () => {
      const resources = jsonResources(resourcesText)
      if (!resources) {
        setError('errors.invalidConfigJson')
        return
      }
      const staticHeaders = headersText.trim() ? jsonObject(headersText) : undefined
      if (headersText.trim() && !staticHeaders) {
        setError('errors.invalidConfigJson')
        return
      }
      const connectionDraft = {
        baseUrl,
        auth: authValue(authKind, headerName),
        ...(staticHeaders ? { staticHeaders } : {}),
      }
      await api.updateRestSource(workspace.id, connection.id, {
        displayName,
        connection: connectionDraft,
        resources,
        ...(hasSecretInput(authKind, secrets) ? { secrets } : {}),
      })
      setSecrets({})
      setHeadersText('')
      setMessage(t('sourceManagement.saved'))
      await refresh()
    })
  const rotateCredentials = () =>
    run(async () => {
      await api.rotateRestCredentials(workspace.id, connection.id, { secrets })
      setSecrets({})
      setMessage(t('sourceManagement.credentialsRotated'))
      await refresh()
    })

  const recover = () =>
    run(async () => {
      await api.recoverConnection(workspace.id, connection.id)
      setMessage(t('sourceManagement.recoveryQueued'))
      await refresh()
    })

  const disconnect = () => {
    if (!window.confirm(t('sourceManagement.disconnectConfirm'))) return
    void run(async () => {
      await api.disconnectConnection(workspace.id, connection.id)
      await client.invalidateQueries()
      await navigate({ to: '/integrations' })
    })
  }

  return (
    <Card title={t('sourceManagement.title')}>
      <details className="management-panel">
        <summary>
          <span>{t('sourceManagement.openEditor')}</span>
          <span className="aera-muted">{t('sourceManagement.openEditorHint')}</span>
        </summary>
        <div className="form management-panel__body">
          <div className="form-row">
            <label>
              <span>{t('wizard.displayName')}</span>
              <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
            </label>
            <label>
              <span>{t('wizard.baseUrl')}</span>
              <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} inputMode="url" />
            </label>
          </div>
          <div className="form-row">
            <label>
              <span>{t('wizard.authKind')}</span>
              <select
                value={authKind}
                onChange={(e) => {
                  setAuthKind(e.target.value as RestAuthDto['kind'])
                  setSecrets({})
                }}
              >
                <option value="bearer">{t('wizard.auth.bearer')}</option>
                <option value="api_key_header">{t('wizard.auth.api_key_header')}</option>
                <option value="basic">{t('wizard.auth.basic')}</option>
              </select>
            </label>
            {authKind === 'api_key_header' && (
              <label>
                <span>{t('wizard.headerName')}</span>
                <input value={headerName} onChange={(e) => setHeaderName(e.target.value)} />
              </label>
            )}
          </div>
          <label>
            <span>{t('sourceManagement.resources')}</span>
            <textarea
              rows={12}
              value={resourcesText}
              onChange={(e) => setResourcesText(e.target.value)}
              spellCheck={false}
              data-testid="source-resources-json"
            />
          </label>
          <details className="advanced">
            <summary>{t('wizard.staticHeaders')}</summary>
            <p className="aera-muted note">
              {t('sourceManagement.headersHint', {
                names: source.staticHeaderNames.join(', ') || '—',
              })}
            </p>
            <textarea
              rows={5}
              value={headersText}
              onChange={(e) => setHeadersText(e.target.value)}
              placeholder='{"X-Tenant":"branch-a"}'
              spellCheck={false}
            />
          </details>
          <div className="form-row">
            {authKind === 'bearer' && (
              <label>
                <span>{t('wizard.secret.token')}</span>
                <input
                  type="password"
                  autoComplete="off"
                  value={secrets.token ?? ''}
                  onChange={(e) => setSecrets({ token: e.target.value })}
                />
              </label>
            )}
            {authKind === 'api_key_header' && (
              <label>
                <span>{t('wizard.secret.apiKey')}</span>
                <input
                  type="password"
                  autoComplete="off"
                  value={secrets.apiKey ?? ''}
                  onChange={(e) => setSecrets({ apiKey: e.target.value })}
                />
              </label>
            )}
            {authKind === 'basic' && (
              <>
                <label>
                  <span>{t('wizard.secret.username')}</span>
                  <input
                    autoComplete="off"
                    value={secrets.username ?? ''}
                    onChange={(e) => setSecrets({ ...secrets, username: e.target.value })}
                  />
                </label>
                <label>
                  <span>{t('wizard.secret.password')}</span>
                  <input
                    type="password"
                    autoComplete="off"
                    value={secrets.password ?? ''}
                    onChange={(e) => setSecrets({ ...secrets, password: e.target.value })}
                  />
                </label>
              </>
            )}
          </div>
          <p className="aera-muted note">{t('sourceManagement.secretHint')}</p>
          <div className="row-gap">
            <button
              type="button"
              className="aera-button"
              disabled={busy}
              onClick={() => void saveConfig()}
              data-testid="save-source-config"
            >
              {t('sourceManagement.saveConfig')}
            </button>
            <button
              type="button"
              className="aera-button aera-button--secondary"
              disabled={busy}
              onClick={() => void rotateCredentials()}
              data-testid="rotate-credentials"
            >
              {t('sourceManagement.rotateCredentials')}
            </button>
            <button
              type="button"
              className="aera-button aera-button--secondary"
              disabled={busy}
              onClick={() => void recover()}
              data-testid="recover-source"
            >
              {t('sourceManagement.recover')}
            </button>
            <button
              type="button"
              className="link-button link-button--danger"
              disabled={busy}
              onClick={disconnect}
              data-testid="disconnect-source"
            >
              {t('sourceManagement.disconnect')}
            </button>
          </div>
          {message && <p className="test-result test-result--good">{message}</p>}
          {error && <p className="form-error">{t(error)}</p>}
        </div>
      </details>
    </Card>
  )
}
