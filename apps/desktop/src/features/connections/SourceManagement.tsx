import { ApiError } from '@aera/api-client'
import type {
  ConnectionDetailDto,
  RestAuthDto,
  RestPaginationDto,
  RestResourceDto,
  RestSecretsDto,
} from '@aera/contracts'
import { Card, useI18n } from '@aera/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { api } from '../../api'
import { useWorkspace } from '../../state'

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
  // Catalog-built sources (other auth kinds) are not edited here; see ConnectionDetail.
  const [authKind, setAuthKind] = useState<RestAuthDto['kind']>(
    source.authKind === 'api_key_header' || source.authKind === 'basic'
      ? source.authKind
      : 'bearer',
  )
  const [headerName, setHeaderName] = useState(source.headerName ?? 'X-Api-Key')
  const [resources, setResources] = useState<RestResourceDto[]>(() => source.resources)
  const [headersText, setHeadersText] = useState('')
  const [secrets, setSecrets] = useState<RestSecretsDto>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [impactAcknowledged, setImpactAcknowledged] = useState(false)
  const changesHistory = resources.some((resource, index) => {
    const original = source.resources[index]
    if (!original) return true
    return (
      resource.path !== original.path ||
      resource.responseRoot !== original.responseRoot ||
      resource.idPath !== original.idPath ||
      resource.createdAtPath !== original.createdAtPath ||
      resource.updatedAtPath !== original.updatedAtPath
    )
  })

  const updateResource = (index: number, patch: Partial<RestResourceDto>) =>
    setResources((current) =>
      current.map((resource, position) =>
        position === index ? { ...resource, ...patch } : resource,
      ),
    )

  const updatePagination = (index: number, pagination: RestPaginationDto) =>
    updateResource(index, { pagination })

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
      if (
        resources.length === 0 ||
        resources.some((resource) => !resource.key || !resource.path || !resource.idPath)
      ) {
        setError('sourceManagement.resourceRequired')
        return
      }
      if (changesHistory && !impactAcknowledged) {
        setError('sourceManagement.impactRequired')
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
          <div className="source-resource-editor">
            <h3>{t('sourceManagement.resources')}</h3>
            <p className="aera-muted note">{t('sourceManagement.identityLocked')}</p>
            {resources.map((resource, index) => {
              const pagination = resource.pagination ?? { kind: 'none' }
              return (
                <fieldset className="source-resource-card" key={index}>
                  <legend>{resource.key || t('wizard.newResource')}</legend>
                  <div className="form-row">
                    <label>
                      <span>{t('sourceManagement.resourceKey')}</span>
                      <input value={resource.key} readOnly />
                    </label>
                    <label>
                      <span>{t('wizard.entityType')}</span>
                      <select value={resource.entityType} disabled>
                        {[
                          'customer',
                          'lead',
                          'opportunity',
                          'booking',
                          'order',
                          'payment',
                          'product_or_service',
                          'staff_member',
                          'location',
                        ].map((type) => (
                          <option value={type} key={type}>
                            {t(`entity.${type}`)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>{t('wizard.resourcePath')}</span>
                      <input
                        value={resource.path}
                        onChange={(event) => updateResource(index, { path: event.target.value })}
                      />
                    </label>
                  </div>
                  <div className="form-row">
                    <label>
                      <span>{t('wizard.responseRoot')}</span>
                      <input
                        value={resource.responseRoot ?? ''}
                        onChange={(event) =>
                          updateResource(index, { responseRoot: event.target.value })
                        }
                      />
                    </label>
                    <label>
                      <span>{t('sourceManagement.externalId')}</span>
                      <input
                        value={resource.idPath}
                        onChange={(event) => updateResource(index, { idPath: event.target.value })}
                      />
                    </label>
                    <label>
                      <span>{t('sourceManagement.updatedAt')}</span>
                      <input
                        value={resource.updatedAtPath ?? ''}
                        onChange={(event) =>
                          updateResource(index, { updatedAtPath: event.target.value })
                        }
                      />
                    </label>
                  </div>
                  <div className="form-row">
                    <label>
                      <span>{t('wizard.pagination')}</span>
                      <select
                        value={pagination.kind}
                        onChange={(event) => {
                          const kind = event.target.value as RestPaginationDto['kind']
                          updatePagination(
                            index,
                            kind === 'page'
                              ? { kind, pageParam: 'page', sizeParam: 'per_page', firstPage: 1 }
                              : kind === 'offset'
                                ? { kind, offsetParam: 'offset', limitParam: 'limit' }
                                : kind === 'cursor'
                                  ? { kind, cursorParam: 'cursor', nextCursorPath: 'next_cursor' }
                                  : { kind: 'none' },
                          )
                        }}
                      >
                        {(['none', 'page', 'offset', 'cursor'] as const).map((kind) => (
                          <option key={kind} value={kind}>
                            {t(`wizard.pagination.${kind}`)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>{t('wizard.pageSize')}</span>
                      <input
                        type="number"
                        min={1}
                        max={200}
                        value={resource.pageSize ?? 50}
                        onChange={(event) =>
                          updateResource(index, { pageSize: Number(event.target.value) })
                        }
                      />
                    </label>
                    <label>
                      <span>{t('sourceManagement.timeout')}</span>
                      <input
                        type="number"
                        min={1000}
                        max={60000}
                        value={resource.timeoutMs ?? 10000}
                        onChange={(event) =>
                          updateResource(index, { timeoutMs: Number(event.target.value) })
                        }
                      />
                    </label>
                  </div>
                  {pagination.kind === 'page' && (
                    <div className="form-row">
                      <label>
                        <span>{t('wizard.param.page')}</span>
                        <input
                          value={pagination.pageParam}
                          onChange={(event) =>
                            updatePagination(index, {
                              ...pagination,
                              pageParam: event.target.value,
                            })
                          }
                        />
                      </label>
                      <label>
                        <span>{t('wizard.param.size')}</span>
                        <input
                          value={pagination.sizeParam ?? ''}
                          onChange={(event) =>
                            updatePagination(index, {
                              ...pagination,
                              sizeParam: event.target.value,
                            })
                          }
                        />
                      </label>
                      <label>
                        <span>{t('sourceManagement.firstPage')}</span>
                        <select
                          value={pagination.firstPage}
                          onChange={(event) =>
                            updatePagination(index, {
                              ...pagination,
                              firstPage: Number(event.target.value) as 0 | 1,
                            })
                          }
                        >
                          <option value={0}>0</option>
                          <option value={1}>1</option>
                        </select>
                      </label>
                    </div>
                  )}
                  {pagination.kind === 'offset' && (
                    <div className="form-row">
                      <label>
                        <span>{t('wizard.param.offset')}</span>
                        <input
                          value={pagination.offsetParam}
                          onChange={(event) =>
                            updatePagination(index, {
                              ...pagination,
                              offsetParam: event.target.value,
                            })
                          }
                        />
                      </label>
                      <label>
                        <span>{t('wizard.param.limit')}</span>
                        <input
                          value={pagination.limitParam}
                          onChange={(event) =>
                            updatePagination(index, {
                              ...pagination,
                              limitParam: event.target.value,
                            })
                          }
                        />
                      </label>
                    </div>
                  )}
                  {pagination.kind === 'cursor' && (
                    <div className="form-row">
                      <label>
                        <span>{t('wizard.param.cursor')}</span>
                        <input
                          value={pagination.cursorParam}
                          onChange={(event) =>
                            updatePagination(index, {
                              ...pagination,
                              cursorParam: event.target.value,
                            })
                          }
                        />
                      </label>
                      <label>
                        <span>{t('wizard.param.nextCursor')}</span>
                        <input
                          value={pagination.nextCursorPath}
                          onChange={(event) =>
                            updatePagination(index, {
                              ...pagination,
                              nextCursorPath: event.target.value,
                            })
                          }
                        />
                      </label>
                      <label>
                        <span>{t('wizard.param.size')}</span>
                        <input
                          value={pagination.sizeParam ?? ''}
                          onChange={(event) =>
                            updatePagination(index, {
                              ...pagination,
                              sizeParam: event.target.value,
                            })
                          }
                        />
                      </label>
                    </div>
                  )}
                  <details className="advanced">
                    <summary>{t('sourceManagement.advancedResource')}</summary>
                    <div className="form-row">
                      <label>
                        <span>{t('sourceManagement.createdAt')}</span>
                        <input
                          value={resource.createdAtPath ?? ''}
                          onChange={(event) =>
                            updateResource(index, { createdAtPath: event.target.value })
                          }
                        />
                      </label>
                      <label>
                        <span>{t('sourceManagement.updatedSince')}</span>
                        <input
                          value={resource.updatedSinceParam ?? ''}
                          onChange={(event) =>
                            updateResource(index, { updatedSinceParam: event.target.value })
                          }
                        />
                      </label>
                    </div>
                  </details>
                </fieldset>
              )
            })}
          </div>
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
          {changesHistory && (
            <label className="source-impact-acknowledgement">
              <input
                type="checkbox"
                checked={impactAcknowledged}
                onChange={(event) => setImpactAcknowledged(event.target.checked)}
              />
              <span>{t('sourceManagement.historyImpact')}</span>
            </label>
          )}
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
