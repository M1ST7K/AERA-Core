import { ApiError } from '@aera/api-client'
import type {
  ActivatedPresetSourceDto,
  ActivatedSourceDto,
  ConnectorPresetDto,
} from '@aera/contracts'
import type { GoogleAnalyticsDiscoveryDto } from '@aera/contracts/google-analytics'
import { Card, useI18n } from '@aera/ui'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import { api, API_URL } from '../../api'
import { OAuthBrowserError, openOAuthUrl } from '../../oauth-browser'
import { Field } from '../../pages/form'
import { useWorkspace } from '../../state'

const CATEGORY_ORDER = [
  'crm',
  'sales',
  'ecommerce',
  'marketplace',
  'payments',
  'accounting',
  'booking',
  'analytics',
  'marketing',
  'support',
  'other',
]

const sleep = (ms: number) => new Promise((resolve) => globalThis.setTimeout(resolve, ms))

class GoogleAnalyticsFlowError extends Error {
  constructor(readonly messageKey: string) {
    super(messageKey)
    this.name = 'GoogleAnalyticsFlowError'
  }
}

function googleAnalyticsErrorKey(error: unknown): string {
  if (error instanceof GoogleAnalyticsFlowError) return error.messageKey
  if (error instanceof OAuthBrowserError)
    return error.code === 'OAUTH_BROWSER_BLOCKED'
      ? 'presets.googleAnalytics.browserBlocked'
      : 'presets.googleAnalytics.error'
  if (error instanceof ApiError) {
    if (error.code === 'OAUTH_SELECTION_INVALID') return 'presets.googleAnalytics.selectionExpired'
    if (error.code === 'OAUTH_PROVIDER_DENIED') return 'presets.googleAnalytics.providerDenied'
  }
  return 'presets.googleAnalytics.error'
}

function errorFields(error: unknown): Record<string, string> {
  if (error instanceof ApiError)
    return Object.keys(error.fields).length ? error.fields : { _: error.messageKey }
  return { _: 'errors.generic' }
}

/** Searchable catalog grouped by category; the server owns every endpoint and mapping. */
function PresetList({ onPick }: { onPick: (preset: ConnectorPresetDto) => void }) {
  const { t } = useI18n()
  const [search, setSearch] = useState('')
  const query = useQuery({
    queryKey: ['connector-presets', 'ru'],
    queryFn: () => api.connectorPresets('ru'),
    staleTime: 5 * 60_000,
  })
  const groups = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase('ru')
    const matches = (query.data?.presets ?? []).filter(
      (p) =>
        !needle ||
        p.name.toLocaleLowerCase('ru').includes(needle) ||
        p.id.includes(needle) ||
        p.reads.toLocaleLowerCase('ru').includes(needle),
    )
    return CATEGORY_ORDER.map((category) => ({
      category,
      presets: matches
        .filter((p) => p.category === category)
        .sort((a, b) => a.name.localeCompare(b.name, 'ru')),
    })).filter((g) => g.presets.length > 0)
  }, [query.data, search])
  const total = groups.reduce((sum, g) => sum + g.presets.length, 0)

  if (query.isError)
    return (
      <div className="form-error" role="alert">
        {t('errors.generic')}
      </div>
    )
  return (
    <Card title={t('presets.title')}>
      <div className="preset-toolbar">
        <label className="channels-search">
          <span className="sr-only">{t('presets.search')}</span>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('presets.searchPlaceholder')}
            data-testid="preset-search"
            autoFocus
          />
        </label>
        <span className="aera-muted">{t('presets.count', { count: total })}</span>
      </div>
      {query.isPending && <p className="aera-muted">{t('app.loading')}</p>}
      {!query.isPending && total === 0 && <p className="aera-muted">{t('presets.empty')}</p>}
      {groups.map((g) => (
        <section key={g.category} className="preset-group">
          <h3>{t(`presets.category.${g.category}`)}</h3>
          <div className="preset-grid">
            {g.presets.map((p) => (
              <button
                type="button"
                key={p.id}
                className="preset-card"
                onClick={() => onPick(p)}
                data-testid={`preset-${p.id}`}
              >
                <span className="preset-card__head">
                  <strong>{p.name}</strong>
                  <span className={`preset-badge preset-badge--${p.method}`}>
                    {t(`presets.method.${p.method}`)}
                  </span>
                </span>
                <span className="aera-muted">{p.reads}</span>
              </button>
            ))}
          </div>
        </section>
      ))}
    </Card>
  )
}

function WebhookResult({
  preset,
  result,
  onDone,
}: {
  preset: ConnectorPresetDto
  result: ActivatedPresetSourceDto
  onDone: () => void
}) {
  const { t } = useI18n()
  const webhook = result.webhook!
  const url = `${API_URL.replace(/\/v1$/, '')}${webhook.path}`
  return (
    <Card title={t('presets.webhook.title')}>
      <p className="form-error" role="status">
        {t('presets.webhook.once')}
      </p>
      <dl className="connection-facts">
        <div>
          <dt>{t('presets.webhook.url')}</dt>
          <dd className="connection-breakable">
            <code data-testid="webhook-url">{url}</code>
          </dd>
        </div>
        <div>
          <dt>{t('presets.webhook.header')}</dt>
          <dd>
            <code>{webhook.header}</code>
          </dd>
        </div>
        <div>
          <dt>{t('presets.webhook.secret')}</dt>
          <dd className="connection-breakable">
            <code data-testid="webhook-secret">{webhook.secret}</code>
          </dd>
        </div>
      </dl>
      <IntegratorSteps preset={preset} />
      <div className="wizard-nav">
        <button type="button" className="aera-button" onClick={onDone}>
          {t('presets.webhook.done')}
        </button>
      </div>
    </Card>
  )
}

function IntegratorSteps({ preset }: { preset: ConnectorPresetDto }) {
  const { t } = useI18n()
  const instructions = preset.instructions
  if (!instructions) return null
  return (
    <div className="preset-instructions">
      <h3>{t('presets.integrator.platforms')}</h3>
      <ul className="preset-platforms">
        {preset.integrators.map((i) => (
          <li key={i.id}>
            {i.name}: <code className="connection-breakable">{i.url}</code>
          </li>
        ))}
      </ul>
      <h3>{t('presets.integrator.steps')}</h3>
      <ol>
        {instructions.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      {instructions.events.map((e) => (
        <details key={`${e.entityType}:${e.trigger}`} className="preset-event" open>
          <summary>
            {t('presets.integrator.event')}: {e.trigger}
          </summary>
          <span className="aera-muted">{t('presets.integrator.body')}</span>
          <pre>{JSON.stringify(e.bodyTemplate, null, 2)}</pre>
        </details>
      ))}
    </div>
  )
}

function GoogleAnalyticsPropertyPicker({
  discovery,
  busy,
  error,
  onBack,
  onSelect,
}: {
  discovery: GoogleAnalyticsDiscoveryDto
  busy: boolean
  error: string | null
  onBack: () => void
  onSelect: (propertyId: string) => void
}) {
  const { t } = useI18n()
  const [propertyId, setPropertyId] = useState(discovery.properties[0]?.propertyId ?? '')
  return (
    <Card title={t('presets.googleAnalytics.pickTitle')}>
      <p>{t('presets.googleAnalytics.pickBody')}</p>
      {error && (
        <div className="form-error" role="alert">
          {t(error)}
        </div>
      )}
      <div className="form-grid">
        <Field label={t('presets.googleAnalytics.property')}>
          <select
            value={propertyId}
            onChange={(event) => setPropertyId(event.target.value)}
            data-testid="google-analytics-property"
          >
            {discovery.properties.map((property) => (
              <option key={property.propertyId} value={property.propertyId}>
                {property.accountName} — {property.propertyName} ({property.propertyId})
              </option>
            ))}
          </select>
        </Field>
      </div>
      <p className="aera-muted note">{t('presets.googleAnalytics.tokenNote')}</p>
      <div className="wizard-nav">
        <button
          type="button"
          className="aera-button aera-button--secondary"
          onClick={onBack}
          disabled={busy}
        >
          ← {t('presets.back')}
        </button>
        <button
          type="button"
          className="aera-button"
          disabled={busy || !propertyId}
          onClick={() => onSelect(propertyId)}
          data-testid="google-analytics-property-connect"
        >
          {busy ? t('presets.connecting') : t('presets.connect')}
        </button>
      </div>
    </Card>
  )
}

/** Inputs of one preset. Secret values live only in this component's state until submitted. */
function PresetForm({
  preset,
  onBack,
  onActivated,
  onWebhook,
}: {
  preset: ConnectorPresetDto
  onBack: () => void
  onActivated: (result: ActivatedSourceDto) => void
  onWebhook: (result: ActivatedPresetSourceDto) => void
}) {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const googleAnalytics = preset.id === 'google-analytics' && preset.oauth === true
  const visibleFields = preset.fields.filter(
    (field) => !(googleAnalytics && field.key === 'propertyId'),
  )
  const [displayName, setDisplayName] = useState(preset.name)
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(visibleFields.map((f) => [f.key, f.default ?? ''])),
  )
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [discovery, setDiscovery] = useState<GoogleAnalyticsDiscoveryDto | null>(null)
  const [propertyError, setPropertyError] = useState<string | null>(null)
  const workspaceIdRef = useRef(workspace.id)

  useEffect(() => {
    const activeWorkspaceId = workspace.id
    workspaceIdRef.current = activeWorkspaceId
    return () => {
      if (workspaceIdRef.current === activeWorkspaceId) workspaceIdRef.current = ''
    }
  }, [workspace.id])

  const oauthValues = () =>
    Object.fromEntries(Object.entries(values).filter(([, value]) => value.trim() !== ''))

  const startGoogleAnalytics = async () => {
    const startedWorkspaceId = workspace.id
    const started = await api.startOAuthSource(startedWorkspaceId, 'google-analytics', {
      values: oauthValues(),
    })
    await openOAuthUrl(started.authorizeUrl)
    const deadline = Date.now() + 10 * 60_000
    while (Date.now() < deadline) {
      if (workspaceIdRef.current !== startedWorkspaceId)
        throw new GoogleAnalyticsFlowError('presets.googleAnalytics.workspaceChanged')
      const status = await api.googleAnalyticsOAuthStatus(startedWorkspaceId, started.nonce)
      if (status.status === 'ready') {
        if (
          workspaceIdRef.current !== startedWorkspaceId ||
          status.discovery.workspaceId !== startedWorkspaceId
        )
          throw new GoogleAnalyticsFlowError('presets.googleAnalytics.workspaceChanged')
        setDiscovery(status.discovery)
        return
      }
      if (status.status === 'error')
        throw new GoogleAnalyticsFlowError(
          status.code === 'OAUTH_PROVIDER_DENIED'
            ? 'presets.googleAnalytics.providerDenied'
            : 'presets.googleAnalytics.error',
        )
      await sleep(1_250)
    }
    throw new GoogleAnalyticsFlowError('presets.googleAnalytics.timeout')
  }

  const submit = async () => {
    setBusy(true)
    setErrors({})
    try {
      if (googleAnalytics) {
        await startGoogleAnalytics()
        return
      }
      const result = await api.createPresetSource(workspace.id, preset.id, {
        displayName: displayName.trim(),
        values: oauthValues(),
      })
      setValues({})
      if (result.webhook) onWebhook(result)
      else if (result.jobId && result.jobState)
        onActivated({
          connection: result.connection,
          jobId: result.jobId,
          jobState: result.jobState,
        })
    } catch (error) {
      setErrors(googleAnalytics ? { _: googleAnalyticsErrorKey(error) } : errorFields(error))
    } finally {
      setBusy(false)
    }
  }

  const selectGoogleAnalytics = async (propertyId: string) => {
    if (!discovery) return
    if (
      discovery.workspaceId !== workspace.id ||
      workspaceIdRef.current !== discovery.workspaceId
    ) {
      setDiscovery(null)
      setPropertyError(null)
      setErrors({ _: 'presets.googleAnalytics.workspaceChanged' })
      return
    }
    setBusy(true)
    setPropertyError(null)
    try {
      const result = await api.selectGoogleAnalytics({
        selectionId: discovery.selectionId,
        propertyId,
      })
      if (workspaceIdRef.current !== discovery.workspaceId) return
      const { jobId, jobState, ...connection } = result.source
      onActivated({ connection, jobId, jobState })
    } catch (error) {
      setPropertyError(googleAnalyticsErrorKey(error))
    } finally {
      setBusy(false)
    }
  }

  if (googleAnalytics && discovery)
    return (
      <GoogleAnalyticsPropertyPicker
        discovery={discovery}
        busy={busy}
        error={propertyError}
        onBack={() => {
          setDiscovery(null)
          setPropertyError(null)
        }}
        onSelect={(propertyId) => void selectGoogleAnalytics(propertyId)}
      />
    )

  return (
    <Card title={preset.name}>
      <div className="preset-meta">
        <span className={`preset-badge preset-badge--${preset.method}`}>
          {t(`presets.method.${preset.method}`)}
        </span>
        <span className="aera-muted">{t(`presets.region.${preset.region}`)}</span>
        <span className="connection-breakable">
          {t('presets.docs')}: <code>{preset.docsUrl}</code>
        </span>
      </div>
      <p>
        <strong>{t('presets.reads')}:</strong> {preset.reads}
      </p>
      {preset.notes && (
        <p className="aera-muted note">
          <strong>{t('presets.notes')}:</strong> {preset.notes}
        </p>
      )}
      {preset.instructions && (
        <p className="aera-muted note">
          <strong>{t('presets.integrator.reason')}:</strong> {preset.instructions.reason}
        </p>
      )}
      {googleAnalytics && (
        <p className="aera-muted note">{t('presets.googleAnalytics.description')}</p>
      )}
      {errors['_'] && (
        <div className="form-error" role="alert">
          {t(errors['_'])}
        </div>
      )}
      <div className="form-grid">
        {!googleAnalytics && (
          <Field label={t('wizard.displayName')} error={errors['displayName']}>
            <input
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              maxLength={80}
            />
          </Field>
        )}
        {visibleFields.map((f) => (
          <Field
            key={f.key}
            label={f.optional ? `${f.label} (${t('presets.optional')})` : f.label}
            hint={f.help}
            error={errors[f.key]}
          >
            {f.options ? (
              <select
                value={values[f.key] ?? ''}
                onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
              >
                {f.options.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type={f.secret ? 'password' : 'text'}
                autoComplete="off"
                spellCheck={false}
                value={values[f.key] ?? ''}
                placeholder={f.placeholder ?? ''}
                onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                data-testid={`preset-field-${f.key}`}
              />
            )}
          </Field>
        ))}
      </div>
      {visibleFields.some((f) => f.secret) && (
        <p className="aera-muted note">{t('presets.secretNote')}</p>
      )}
      {preset.method === 'integrator' && <IntegratorSteps preset={preset} />}
      <div className="wizard-nav">
        <button
          type="button"
          className="aera-button aera-button--secondary"
          onClick={onBack}
          disabled={busy}
        >
          ← {t('presets.back')}
        </button>
        <button
          type="button"
          className="aera-button"
          onClick={() => void submit()}
          disabled={busy}
          data-testid="preset-connect"
        >
          {busy
            ? googleAnalytics
              ? t('presets.googleAnalytics.waiting')
              : t('presets.connecting')
            : googleAnalytics && errors['_']
              ? t('presets.googleAnalytics.retry')
              : preset.method === 'integrator'
                ? t('presets.integrator.create')
                : t('presets.connect')}
        </button>
      </div>
    </Card>
  )
}

function WorkspacePresetPicker({
  onActivated,
  onClose,
}: {
  onActivated: (result: ActivatedSourceDto) => void
  onClose: () => void
}) {
  const [preset, setPreset] = useState<ConnectorPresetDto | null>(null)
  const [webhook, setWebhook] = useState<ActivatedPresetSourceDto | null>(null)
  if (preset && webhook) return <WebhookResult preset={preset} result={webhook} onDone={onClose} />
  if (preset)
    return (
      <PresetForm
        preset={preset}
        onBack={() => setPreset(null)}
        onActivated={onActivated}
        onWebhook={setWebhook}
      />
    )
  return <PresetList onPick={setPreset} />
}

export function PresetPicker(props: {
  onActivated: (result: ActivatedSourceDto) => void
  onClose: () => void
}) {
  const { workspace } = useWorkspace()
  return <WorkspacePresetPicker key={workspace.id} {...props} />
}
