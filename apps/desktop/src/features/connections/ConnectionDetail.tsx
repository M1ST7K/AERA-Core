import { ApiError } from '@aera/api-client'
import type { MappingImpactDto, StatusMapsDto } from '@aera/contracts'
import { MAPPABLE_STATES, type CanonicalType, type OutcomeState } from '@aera/domain'
import { Card, SeverityBadge, StatusPill, formatAgo, useI18n } from '@aera/ui'
import { useQueryClient } from '@tanstack/react-query'
import { Link, useParams } from '@tanstack/react-router'
import { useState } from 'react'
import { api } from '../../api'
import { useConnection, useSyncConnection } from '../../queries'
import { useWorkspace } from '../../state'
import { QueryView, SyncStateBadge } from '../../pages/common'
import { FieldError } from '../../pages/form'
import { SourceManagement } from './SourceManagement'

function MappingEditor({
  connectionId,
  version,
  fieldMaps,
  statusMaps,
}: {
  connectionId: string
  version: number
  fieldMaps: NonNullable<Parameters<typeof api.previewMapping>[2]>['fieldMaps']
  statusMaps: StatusMapsDto
}) {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  const [draft, setDraft] = useState<StatusMapsDto>(statusMaps)
  const [fieldText, setFieldText] = useState(() => JSON.stringify(fieldMaps, null, 2))
  const [impact, setImpact] = useState<MappingImpactDto | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)

  const natives = (type: string) =>
    [
      ...new Set([...Object.keys(draft[type] ?? {}), ...(impact?.validation.statuses[type] ?? [])]),
    ].sort()
  const types = [
    ...new Set([...Object.keys(draft), ...Object.keys(impact?.validation.statuses ?? {})]),
  ]

  const fieldDraft = () => {
    try {
      const value: unknown = JSON.parse(fieldText)
      if (value && typeof value === 'object' && !Array.isArray(value))
        return value as typeof fieldMaps
    } catch {
      // handled below
    }
    setError('errors.invalidMappingJson')
    return null
  }

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (e) {
      setError(e instanceof ApiError ? e.messageKey : 'errors.generic')
    } finally {
      setBusy(false)
    }
  }

  const preview = () =>
    run(async () => {
      const fields = fieldDraft()
      if (!fields) return
      setConfirmed(false)
      setSaved(null)
      setImpact(
        await api.previewMapping(workspace.id, connectionId, {
          fieldMaps: fields,
          statusMaps: draft,
        }),
      )
    })

  const save = () =>
    run(async () => {
      const fields = fieldDraft()
      if (!fields) return
      const result = await api.updateMapping(workspace.id, connectionId, {
        baseVersion: version,
        fieldMaps: fields,
        statusMaps: draft,
        confirmHistoricalChange: confirmed,
      })
      setImpact(null)
      setSaved(
        result.reprocessJobId
          ? t('mapping.savedReprocess', { version: result.version })
          : t('mapping.saved', { version: result.version }),
      )
      await client.invalidateQueries()
    })

  return (
    <div className="form">
      <details className="advanced">
        <summary>{t('mapping.fieldMaps')}</summary>
        <p className="aera-muted note">{t('mapping.fieldMapsHint')}</p>
        <textarea
          rows={14}
          value={fieldText}
          onChange={(e) => {
            setFieldText(e.target.value)
            setImpact(null)
            setSaved(null)
          }}
          spellCheck={false}
          data-testid="field-mapping-json"
        />
      </details>
      {types.map((type) => (
        <table className="aera-table" key={type}>
          <thead>
            <tr>
              <th>
                {t(`entity.${type}`)} · {t('map.nativeStatus')}
              </th>
              <th>{t('map.canonicalState')}</th>
            </tr>
          </thead>
          <tbody>
            {natives(type).map((native) => (
              <tr key={native}>
                <td>
                  <code>{native}</code>
                </td>
                <td>
                  <select
                    value={draft[type]?.[native] ?? ''}
                    onChange={(e) => {
                      const byType = { ...(draft[type] ?? {}) }
                      if (e.target.value) byType[native] = e.target.value as OutcomeState
                      else delete byType[native]
                      setDraft({ ...draft, [type]: byType })
                      setImpact(null)
                    }}
                    data-testid={`edit-status-${type}-${native}`}
                  >
                    <option value="">{t('map.unmapped')}</option>
                    {(MAPPABLE_STATES[type as CanonicalType] ?? []).map((s) => (
                      <option key={s} value={s}>
                        {t(`state.${s}`)}
                      </option>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}
      <div className="row-gap">
        <button
          type="button"
          className="aera-button aera-button--secondary"
          onClick={() => void preview()}
          disabled={busy}
          data-testid="preview-mapping"
        >
          {t('mapping.preview')}
        </button>
      </div>
      {impact && (
        <div className="impact" data-testid="mapping-impact">
          {impact.changes.length === 0 ? (
            <p className="aera-muted">{t('mapping.noChanges')}</p>
          ) : (
            <>
              <ul>
                {impact.changes.map((c) => (
                  <li key={`${c.scope}.${c.resourceOrType}.${c.field}`}>
                    {c.scope === 'status'
                      ? `${t(`entity.${c.resourceOrType}`)} «${c.field}»`
                      : `${c.resourceOrType}.${c.field}`}
                    : {c.before ? (c.scope === 'status' ? t(`state.${c.before}`) : c.before) : '—'}{' '}
                    → {c.after ? (c.scope === 'status' ? t(`state.${c.after}`) : c.after) : '—'}
                  </li>
                ))}
              </ul>
              <p>{t('mapping.affected', { count: impact.affectedRecords })}</p>
              {impact.validation.issues
                .filter((i) => i.severity === 'error')
                .map((i) => (
                  <FieldError key={`${i.resource}${i.field}`} code={i.code} />
                ))}
              {impact.changesHistoricalSemantics && (
                <label className="confirm">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(e) => setConfirmed(e.target.checked)}
                    data-testid="confirm-historical"
                  />
                  {t('mapping.confirm', { count: impact.affectedRecords })}
                </label>
              )}
              <button
                type="button"
                className="aera-button"
                disabled={
                  busy ||
                  !impact.validation.valid ||
                  (impact.changesHistoricalSemantics && !confirmed)
                }
                onClick={() => void save()}
                data-testid="save-mapping"
              >
                {t('mapping.save', { version: version + 1 })}
              </button>
            </>
          )}
        </div>
      )}
      {saved && <p className="test-result test-result--good">{saved}</p>}
      {error && <div className="form-error">{t(error)}</div>}
    </div>
  )
}

export function ConnectionDetailPage() {
  const { t } = useI18n()
  const { connectionId } = useParams({ strict: false }) as { connectionId: string }
  const { workspace } = useWorkspace()
  const query = useConnection(connectionId)
  const sync = useSyncConnection()
  const canManage = workspace.permissions.includes('integrations.manage')

  return (
    <QueryView query={query}>
      {(d) => {
        const c = d.connection
        const now = new Date()
        const lastSync = formatAgo(c.lastSyncAt, now, t) ?? t('integrations.never')
        const mappingVersion = d.mapping ? `v${d.mapping.version}` : '—'
        const showSyncState = c.syncState !== 'succeeded' && c.syncState !== 'stale'

        return (
          <div className="page connection-detail-page">
            <header className="connection-detail-hero">
              <div className="connection-detail-hero__copy">
                <Link to="/integrations" className="connection-detail-back">
                  ← {t('nav.integrations')}
                </Link>
                <div className="connection-detail-title-row">
                  <h1>{c.displayName}</h1>
                  <StatusPill status={c.status} stale={c.stale} />
                  {showSyncState && <SyncStateBadge state={c.syncState} />}
                </div>
                <p>{t(`sync.help.${c.syncState}`)}</p>
              </div>
              <div className="connection-detail-hero__actions">
                {canManage && (
                  <button
                    type="button"
                    className="aera-button"
                    onClick={() => sync.mutate(c.id)}
                    disabled={sync.isPending}
                    data-testid="sync-now"
                  >
                    {t('integrations.syncNow')}
                  </button>
                )}
              </div>
            </header>

            <section className="connection-summary-strip" aria-label={t('detail.health')}>
              <div>
                <span>{t('detail.lastSync')}</span>
                <strong>{lastSync}</strong>
              </div>
              <div>
                <span>{t('detail.records')}</span>
                <strong>{c.recordCount.toLocaleString('ru-RU')}</strong>
              </div>
              <div>
                <span>{t('detail.errors')}</span>
                <strong className={c.errorCount > 0 ? 'is-danger' : undefined}>
                  {c.lastErrorCode
                    ? `${c.errorCount} · ${t(`sync.error.${c.lastErrorCode}`)}`
                    : '—'}
                </strong>
              </div>
              <div>
                <span>{t('detail.mappingSummary')}</span>
                <strong>{mappingVersion}</strong>
              </div>
            </section>

            <nav className="connection-section-nav" aria-label={t('detail.sections')}>
              <a href="#connection-overview">{t('detail.overview')}</a>
              {d.mapping && <a href="#connection-field-mapping">{t('mapping.fieldMaps')}</a>}
              {d.mapping && <a href="#connection-status-mapping">{t('wizard.step.statuses')}</a>}
              <a href="#connection-sync-history">{t('detail.jobs')}</a>
              {d.source && <a href="#connection-configuration">{t('detail.configuration')}</a>}
            </nav>

            <section id="connection-overview" className="connection-detail-section">
              <div className="connection-detail-section__head">
                <div>
                  <span className="connection-detail-eyebrow">{t('detail.overview')}</span>
                  <h2>{t('detail.health')}</h2>
                </div>
              </div>
              <div className="connection-overview-grid">
                <Card className="connection-health-panel">
                  <div className="connection-health-panel__state">
                    <StatusPill status={c.status} stale={c.stale} />
                    {showSyncState && <SyncStateBadge state={c.syncState} />}
                  </div>
                  <dl className="connection-facts">
                    <div>
                      <dt>{t('detail.lastSync')}</dt>
                      <dd>{lastSync}</dd>
                    </div>
                    <div>
                      <dt>{t('detail.records')}</dt>
                      <dd>{c.recordCount.toLocaleString('ru-RU')}</dd>
                    </div>
                    <div>
                      <dt>{t('detail.errors')}</dt>
                      <dd>{c.errorCount || '—'}</dd>
                    </div>
                  </dl>
                  <p className="aera-muted note">{t(`sync.help.${c.syncState}`)}</p>
                </Card>

                {d.source && (
                  <Card className="connection-source-panel">
                    <dl className="connection-facts connection-facts--source">
                      <div>
                        <dt>{t('wizard.baseUrl')}</dt>
                        <dd className="connection-breakable">{d.source.baseUrl}</dd>
                      </div>
                      <div>
                        <dt>{t('wizard.authKind')}</dt>
                        <dd>
                          {t(`wizard.auth.${d.source.authKind}`)}
                          {d.source.headerName ? ` (${d.source.headerName})` : ''} · ••••••
                        </dd>
                      </div>
                      <div>
                        <dt>{t('wizard.step.resources')}</dt>
                        <dd>
                          {d.source.resources
                            .map((r) => `${r.key} (${t(`entity.${r.entityType}`)})`)
                            .join(', ')}
                        </dd>
                      </div>
                      {d.linkRules.length > 0 && (
                        <div>
                          <dt>{t('map.links')}</dt>
                          <dd>
                            {d.linkRules
                              .map((l) => `${l.field} → ${l.toProviderEntityType}`)
                              .join(', ')}
                          </dd>
                        </div>
                      )}
                    </dl>
                  </Card>
                )}
              </div>
            </section>

            {d.mapping && (
              <section className="connection-detail-section connection-mapping-section">
                <div className="connection-detail-section__head" id="connection-field-mapping">
                  <div>
                    <span className="connection-detail-eyebrow">
                      {t('detail.mappingHistory')} · {mappingVersion}
                    </span>
                    <h2>{t('detail.mapping', { version: d.mapping.version })}</h2>
                  </div>
                  <span className="aera-muted connection-version-history">
                    {d.mappingHistory
                      .map(
                        (m) => `v${m.version} · ${new Date(m.createdAt).toLocaleString('ru-RU')}`,
                      )
                      .join(' · ')}
                  </span>
                </div>
                <div id="connection-status-mapping" className="connection-mapping-body">
                  {canManage ? (
                    <MappingEditor
                      key={d.mapping.version}
                      connectionId={c.id}
                      version={d.mapping.version}
                      fieldMaps={d.mapping.fieldMaps}
                      statusMaps={d.mapping.statusMaps}
                    />
                  ) : (
                    <pre className="raw-json">{JSON.stringify(d.mapping.statusMaps, null, 2)}</pre>
                  )}
                </div>
              </section>
            )}

            <section id="connection-sync-history" className="connection-detail-section">
              <div className="connection-detail-section__head">
                <div>
                  <span className="connection-detail-eyebrow">{t('detail.syncHistory')}</span>
                  <h2>{t('detail.jobs')}</h2>
                </div>
              </div>
              <div className="connection-table-wrap">
                <table className="aera-table" data-testid="jobs">
                  <thead>
                    <tr>
                      <th>{t('job.kind')}</th>
                      <th>{t('job.state')}</th>
                      <th className="num">{t('job.fetched')}</th>
                      <th className="num">{t('job.normalized')}</th>
                      <th>{t('job.warnings')}</th>
                      <th>{t('job.finished')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.jobs.map((job) => (
                      <tr key={job.id}>
                        <td>{t(`job.kind.${job.kind}`)}</td>
                        <td>
                          {t(`job.state.${job.state}`)}
                          {job.errorCode ? ` · ${t(`sync.error.${job.errorCode}`)}` : ''}
                          {job.nextRetryAt
                            ? ` · ${t('job.retryAt', {
                                at: new Date(job.nextRetryAt).toLocaleTimeString('ru-RU'),
                              })}`
                            : ''}
                        </td>
                        <td className="num">{job.recordsFetched}</td>
                        <td className="num">{job.recordsNormalized}</td>
                        <td>{job.warnings.map((w) => t(`warning.${w}`)).join(', ') || '—'}</td>
                        <td>
                          {job.finishedAt ? new Date(job.finishedAt).toLocaleString('ru-RU') : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            {d.source && canManage && (
              <section id="connection-configuration" className="connection-detail-section">
                <div className="connection-detail-section__head">
                  <div>
                    <span className="connection-detail-eyebrow">{t('detail.configuration')}</span>
                    <h2>{t('detail.source')}</h2>
                  </div>
                </div>
                {d.source.template === null ? (
                  <SourceManagement connection={c} source={d.source} />
                ) : (
                  <p className="aera-muted note">{t('presets.managedByCatalog')}</p>
                )}
              </section>
            )}

            {d.issues.length > 0 && (
              <section className="connection-detail-section connection-issues-section">
                <div className="connection-detail-section__head">
                  <h2>{t('dq.title')}</h2>
                </div>
                <ul className="issue-list">
                  {d.issues.map((i) => (
                    <li key={i.id}>
                      <SeverityBadge severity={i.severity} /> {t(i.messageKey, i.messageParams)} ·{' '}
                      <span className="aera-muted">{t(i.recommendedActionKey)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )
      }}
    </QueryView>
  )
}
