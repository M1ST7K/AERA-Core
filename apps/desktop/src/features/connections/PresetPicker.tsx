import { ApiError } from '@aera/api-client'
import type {
  ActivatedPresetSourceDto,
  ActivatedSourceDto,
  ConnectorPresetDto,
} from '@aera/contracts'
import { Card, useI18n } from '@aera/ui'
import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { api, API_URL } from '../../api'
import { useWorkspace } from '../../state'
import { Field } from '../../pages/form'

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

function errorFields(error: unknown): Record<string, string> {
  if (error instanceof ApiError)
    return Object.keys(error.fields).length ? error.fields : { _: error.messageKey }
  return { _: 'errors.generic' }
}

/** External URLs are shown as text: the desktop shell has no permission to open a browser. */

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
  const [displayName, setDisplayName] = useState(preset.name)
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(preset.fields.map((f) => [f.key, f.default ?? ''])),
  )
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)

  const submit = async () => {
    setBusy(true)
    setErrors({})
    try {
      const result = await api.createPresetSource(workspace.id, preset.id, {
        displayName: displayName.trim(),
        values: Object.fromEntries(Object.entries(values).filter(([, v]) => v.trim() !== '')),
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
      setErrors(errorFields(error))
    } finally {
      setBusy(false)
    }
  }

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
      {errors['_'] && (
        <div className="form-error" role="alert">
          {t(errors['_'])}
        </div>
      )}
      <div className="form-grid">
        <Field label={t('wizard.displayName')} error={errors['displayName']}>
          <input
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            maxLength={80}
          />
        </Field>
        {preset.fields.map((f) => (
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
      {preset.fields.some((f) => f.secret) && (
        <p className="aera-muted note">{t('presets.secretNote')}</p>
      )}
      {preset.method === 'integrator' && <IntegratorSteps preset={preset} />}
      <div className="wizard-nav">
        <button type="button" className="aera-button aera-button--secondary" onClick={onBack}>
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
            ? t('presets.connecting')
            : preset.method === 'integrator'
              ? t('presets.integrator.create')
              : t('presets.connect')}
        </button>
      </div>
    </Card>
  )
}

export function PresetPicker({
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
