import { ApiError } from '@aera/api-client'
import type {
  ActivatedSourceDto,
  DiscoveredFieldDto,
  EntityFieldMapDto,
  IntegrationCatalogEntryDto,
  LinkRuleDto,
  MappingIssueDto,
  RestAuthDto,
  RestDraftDto,
  RestPaginationDto,
  RestResourceDto,
  RestSampleResultDto,
  RestSecretsDto,
  RestTestResultDto,
  RestValidationDto,
  StatusMapsDto,
} from '@aera/contracts'
import { MAPPABLE_STATES, type CanonicalType, type OutcomeState } from '@aera/domain'
import { Card, useI18n } from '@aera/ui'
import { Link, useNavigate } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { api } from '../../api'
import { openOAuthUrl } from '../../external'
import { useConnection, useConnections, useIntegrationCatalog } from '../../queries'
import { useWorkspace } from '../../state'
import { PageHeader, SyncStateBadge } from '../../pages/common'
import { Field, FieldError } from '../../pages/form'

export const ENTITY_TYPES = [
  'customer',
  'lead',
  'opportunity',
  'booking',
  'order',
  'payment',
  'product_or_service',
  'staff_member',
  'location',
  'operational_signal',
] as const
type EntityType = (typeof ENTITY_TYPES)[number]
const OUTCOME_TYPES = new Set<string>(['opportunity', 'booking', 'order'])
type MapField =
  | 'label'
  | 'status'
  | 'amount'
  | 'confirmed'
  | 'refund'
  | 'customer'
  | 'lead'
  | 'outcome'
  | 'links'
  | 'operational'
const FIELDS_BY_TYPE: Record<EntityType, MapField[]> = {
  customer: ['label'],
  lead: ['status', 'customer'],
  opportunity: ['amount', 'status', 'customer', 'lead', 'links'],
  booking: ['amount', 'status', 'customer', 'lead', 'links'],
  order: ['amount', 'status', 'customer', 'lead', 'links'],
  payment: ['amount', 'confirmed', 'refund', 'outcome', 'customer', 'links'],
  product_or_service: ['label'],
  staff_member: ['label'],
  location: ['label'],
  operational_signal: ['operational'],
}
const RELATION_TARGET: Record<'customer' | 'lead' | 'outcome', (t: string) => boolean> = {
  customer: (t) => t === 'customer',
  lead: (t) => t === 'lead',
  outcome: (t) => OUTCOME_TYPES.has(t),
}

type Step = 'type' | 'connection' | 'resources' | 'mapping' | 'statuses' | 'review' | 'progress'
const STEPS: Step[] = [
  'type',
  'connection',
  'resources',
  'mapping',
  'statuses',
  'review',
  'progress',
]

type ResourceDraft = RestResourceDto & { sample?: RestSampleResultDto }
type XrefRow = { field: string; path: string; target: string }

const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^(\d)/, 'r_$1')
    .slice(0, 40) || 'records'

function newResource(): ResourceDraft {
  return {
    key: '',
    entityType: 'order',
    path: '/',
    responseRoot: '',
    pagination: { kind: 'none' },
    pageSize: 50,
    idPath: '',
  }
}

const defaultOperationalMap = (
  signalKey: string,
): NonNullable<EntityFieldMapDto['operational']> => ({
  kind: { fixed: 'metric' },
  signalKey: { fixed: signalKey },
  unit: { fixed: 'count' },
})

function errorMap(error: unknown): Record<string, string> {
  if (error instanceof ApiError) {
    if (error.status === 404 && error.code === 'NOT_FOUND')
      return { _: 'errors.apiVersionMismatch' }
    return Object.keys(error.fields).length ? error.fields : { _: error.messageKey }
  }
  return { _: 'errors.generic' }
}

function PathSelect({
  value,
  fields,
  onChange,
  optional = true,
  testId,
}: {
  value: string | undefined
  fields: DiscoveredFieldDto[]
  onChange: (path: string | undefined) => void
  optional?: boolean
  testId?: string
}) {
  const { t } = useI18n()
  const known = fields.some((f) => f.path === value)
  return (
    <select
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || undefined)}
      data-testid={testId}
    >
      {optional && <option value="">{t('wizard.notMapped')}</option>}
      {!optional && !value && <option value="">{t('wizard.choosePath')}</option>}
      {value && !known && <option value={value}>{value}</option>}
      {fields.map((f) => (
        <option key={f.path} value={f.path}>
          {f.path} {f.example !== null ? `— ${f.example}` : ''}
        </option>
      ))}
    </select>
  )
}

function Stepper({ step }: { step: Step }) {
  const { t } = useI18n()
  const index = STEPS.indexOf(step)
  return (
    <ol className="stepper">
      {STEPS.map((s, i) => (
        <li key={s} className={i === index ? 'is-current' : i < index ? 'is-done' : undefined}>
          {t(`wizard.step.${s}`)}
        </li>
      ))}
    </ol>
  )
}

function Progress({ activated }: { activated: ActivatedSourceDto }) {
  const { t } = useI18n()
  const detail = useConnection(activated.connection.id)
  const connection = detail.data?.connection ?? activated.connection
  const job = detail.data?.jobs[0] ?? connection.lastJob
  const state = connection.syncState
  const done = state === 'succeeded' || state === 'partial'
  return (
    <Card title={t('wizard.progress.title', { name: connection.displayName })}>
      <div className="progress-panel" data-testid="sync-progress">
        <SyncStateBadge state={state} />
        {job && (
          <div className="kv">
            <span>{t('job.fetched')}</span>
            <strong>{job.recordsFetched}</strong>
            <span>{t('job.normalized')}</span>
            <strong>{job.recordsNormalized}</strong>
            {job.warnings.length > 0 && (
              <>
                <span>{t('job.warnings')}</span>
                <strong>{job.warnings.map((w) => t(`warning.${w}`)).join(', ')}</strong>
              </>
            )}
          </div>
        )}
        <p className="aera-muted">{t(`sync.help.${state}`)}</p>
        <div className="row-gap">
          {done && (
            <Link to="/" className="aera-button" data-testid="open-dashboard">
              {t('wizard.openDashboard')}
            </Link>
          )}
          <Link
            to="/integrations/$connectionId"
            params={{ connectionId: connection.id }}
            className="aera-button aera-button--secondary"
          >
            {t('wizard.openSource')}
          </Link>
        </div>
      </div>
    </Card>
  )
}

export function SourceWizardPage() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const { workspace } = useWorkspace()
  const connections = useConnections()
  const catalog = useIntegrationCatalog()
  const connectionRows = connections.data?.connections
  const refetchConnections = connections.refetch
  const [providerSearch, setProviderSearch] = useState('')
  const [oauthBusy, setOauthBusy] = useState<string | null>(null)
  const [oauthError, setOauthError] = useState<string | null>(null)
  const [oauthWaiting, setOauthWaiting] = useState<{
    providerKey: string
    displayName: string
    existingIds: string[]
  } | null>(null)
  const [step, setStep] = useState<Step>('type')
  const [displayName, setDisplayName] = useState('')
  const [baseUrl, setBaseUrl] = useState('https://')
  const [auth, setAuth] = useState<RestAuthDto>({ kind: 'bearer' })
  // Secrets live only in this component's memory and are dropped after activation.
  const [secrets, setSecrets] = useState<RestSecretsDto>({})
  const [headers, setHeaders] = useState<Array<{ name: string; value: string }>>([])
  const [testPath, setTestPath] = useState('')
  const [testResult, setTestResult] = useState<RestTestResultDto | null>(null)
  const [resources, setResources] = useState<ResourceDraft[]>([newResource()])
  const [current, setCurrent] = useState(0)
  const [fieldMaps, setFieldMaps] = useState<Record<string, EntityFieldMapDto>>({})
  const [xrefs, setXrefs] = useState<Record<string, XrefRow[]>>({})
  const [statusMaps, setStatusMaps] = useState<StatusMapsDto>({})
  const [validation, setValidation] = useState<RestValidationDto | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [activated, setActivated] = useState<ActivatedSourceDto | null>(null)

  const officialProviders = (catalog.data?.providers ?? [])
    .filter((provider) => provider.wave === 'phase1-business')
    .filter((provider) =>
      providerSearch.trim()
        ? provider.displayName
            .toLocaleLowerCase('ru')
            .includes(providerSearch.trim().toLocaleLowerCase('ru'))
        : true,
    )

  const startOfficialOAuth = async (provider: IntegrationCatalogEntryDto) => {
    setOauthBusy(provider.providerKey)
    setOauthError(null)
    try {
      const existingIds = (connections.data?.connections ?? [])
        .filter((connection) => connection.providerKey === provider.providerKey)
        .map((connection) => connection.id)
      const started = await api.startIntegrationOAuth(workspace.id, provider.providerKey)
      await openOAuthUrl(started.authorizationUrl)
      setOauthWaiting({
        providerKey: provider.providerKey,
        displayName: provider.displayName,
        existingIds,
      })
    } catch (error) {
      const mapped = errorMap(error)
      setOauthError(mapped['_'] ?? 'errors.generic')
    } finally {
      setOauthBusy(null)
    }
  }

  useEffect(() => {
    if (!oauthWaiting) return
    const existing = new Set(oauthWaiting.existingIds)
    const connected = connectionRows?.find(
      (connection) =>
        connection.providerKey === oauthWaiting.providerKey && !existing.has(connection.id),
    )
    if (connected) {
      void navigate({
        to: '/integrations/$connectionId',
        params: { connectionId: connected.id },
      })
      return
    }
    const timer = window.setInterval(() => {
      void refetchConnections()
    }, 2_000)
    return () => window.clearInterval(timer)
  }, [connectionRows, navigate, oauthWaiting, refetchConnections])

  const connection = () => ({
    baseUrl: baseUrl.trim(),
    auth,
    staticHeaders: Object.fromEntries(
      headers.filter((h) => h.name.trim()).map((h) => [h.name.trim(), h.value]),
    ),
  })
  const stripped = (): RestResourceDto[] => resources.map(({ sample: _sample, ...r }) => r)
  const mapsWithXrefs = (): Record<string, EntityFieldMapDto> =>
    Object.fromEntries(
      resources.map((r) => {
        const rows = (xrefs[r.key] ?? []).filter((x) => x.field && x.path)
        const map = { ...(fieldMaps[r.key] ?? {}) }
        if (r.entityType === 'operational_signal' && !map.operational)
          map.operational = defaultOperationalMap(r.key)
        if (rows.length) map.crossReferences = rows.map(({ field, path }) => ({ field, path }))
        else delete map.crossReferences
        return [r.key, map]
      }),
    )
  const links = (): LinkRuleDto[] =>
    Object.values(xrefs)
      .flat()
      .filter((x) => x.field && x.path && x.target)
      .map((x) => {
        const [toConnectionId, toProviderEntityType] = x.target.split('::') as [string, string]
        return { field: x.field, toConnectionId, toProviderEntityType }
      })
  const draft = (): RestDraftDto => ({
    connection: connection(),
    resources: stripped(),
    secrets,
    fieldMaps: mapsWithXrefs(),
    statusMaps,
    links: links(),
  })

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setErrors({})
    try {
      await action()
    } catch (error) {
      setErrors(errorMap(error))
    } finally {
      setBusy(false)
    }
  }

  const testConnection = () =>
    run(async () => {
      setTestResult(
        await api.testRestSource(workspace.id, {
          connection: connection(),
          secrets,
          ...(testPath ? { path: testPath } : {}),
        }),
      )
    })

  const updateResource = (
    index: number,
    patch: Partial<ResourceDraft>,
    drop: Array<'sample' | 'createdAtPath' | 'updatedAtPath'> = [],
  ) =>
    setResources((list) =>
      list.map((r, i) => {
        if (i !== index) return r
        const next = { ...r, ...patch }
        for (const key of drop) delete next[key]
        return next
      }),
    )

  const fetchSample = (index: number) =>
    run(async () => {
      const resource = resources[index]!
      const key = resource.key || slug(resource.path)
      const { sample: _s, ...body } = { ...resource, key }
      const sample = await api.sampleRestSource(workspace.id, {
        connection: connection(),
        resource: body,
        secrets,
      })
      const idGuess =
        resource.idPath ||
        sample.fields.find((f) => ['id', 'uid', 'uuid', 'external_id'].includes(f.path))?.path ||
        ''
      updateResource(index, { key, sample, idPath: idGuess })
    })

  const validate = (next: Step) =>
    run(async () => {
      const result = await api.validateRestSource(workspace.id, draft())
      setValidation(result)
      if (!result.issues.some((i) => i.severity === 'error')) setStep(next)
    })

  const activate = () =>
    run(async () => {
      const result = await api.activateRestSource(workspace.id, { ...draft(), displayName })
      setSecrets({})
      setActivated(result)
      setStep('progress')
      void connections.refetch()
    })

  const issuesFor = (resource: string, field: string): MappingIssueDto | undefined =>
    validation?.issues.find((i) => i.resource === resource && i.field === field)
  const issueCode = (resource: string, field: string) => {
    const issue = issuesFor(resource, field)
    return issue ? `${issue.code}` : undefined
  }

  /** `undefined` clears a rule. */
  const setMap = (
    key: string,
    patch: { [K in keyof EntityFieldMapDto]?: EntityFieldMapDto[K] | undefined },
  ) =>
    setFieldMaps((maps) => {
      const merged: Record<string, unknown> = { ...(maps[key] ?? {}), ...patch }
      for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k]
      return { ...maps, [key]: merged as EntityFieldMapDto }
    })

  const linkTargets = (connections.data?.connections ?? [])
    .filter((c) => c.kind === 'business')
    .flatMap((c) =>
      c.resources
        .filter((r) => OUTCOME_TYPES.has(r.entityType))
        .map((r) => ({ value: `${c.id}::${r.key}`, label: `${c.displayName} · ${r.key}` })),
    )

  const slotsFull =
    connections.data !== undefined &&
    connections.data.businessSlots.used >= connections.data.businessSlots.max

  const header = (
    <PageHeader title={t('wizard.title')}>
      <Link to="/integrations" className="aera-button aera-button--secondary">
        {t('wizard.cancel')}
      </Link>
    </PageHeader>
  )

  if (workspace.role === 'viewer')
    return (
      <div className="page">
        {header}
        <Card>
          <p>{t('errors.forbidden')}</p>
        </Card>
      </div>
    )

  return (
    <div className="page wizard">
      {header}
      <Stepper step={step} />
      {errors['_'] && (
        <div className="form-error" role="alert">
          {t(errors['_'])}
        </div>
      )}

      {step === 'type' && (
        <div className="provider-catalog">
          <div className="provider-catalog__toolbar">
            <div>
              <strong>{t('wizard.catalog.title')}</strong>
              <p className="aera-muted">{t('wizard.catalog.body')}</p>
            </div>
            <input
              type="search"
              value={providerSearch}
              onChange={(event) => setProviderSearch(event.target.value)}
              placeholder={t('wizard.catalog.search')}
              aria-label={t('wizard.catalog.search')}
            />
          </div>

          {oauthError && (
            <div className="form-error" role="alert">
              {t(oauthError)}
            </div>
          )}

          {oauthWaiting && (
            <div className="oauth-waiting" role="status">
              <span className="oauth-waiting__pulse" aria-hidden="true" />
              <div>
                <strong>
                  {t('wizard.oauthWaiting.title', { name: oauthWaiting.displayName })}
                </strong>
                <p>{t('wizard.oauthWaiting.body')}</p>
              </div>
              <button
                type="button"
                className="aera-button aera-button--secondary"
                onClick={() => setOauthWaiting(null)}
              >
                {t('wizard.oauthWaiting.stop')}
              </button>
            </div>
          )}

          <div className="source-types source-types--catalog">
            <button
              type="button"
              className="source-type source-type--rest"
              onClick={() => setStep('connection')}
              disabled={slotsFull || oauthWaiting !== null}
              data-testid="source-type-rest"
            >
              <strong>{t('wizard.type.rest')}</strong>
              <span className="aera-muted">{t('wizard.type.restBody')}</span>
              <span className="badge">{t('wizard.catalog.universal')}</span>
            </button>

            {officialProviders.map((provider) => {
              const oauth = provider.authMethods.includes('oauth2')
              const consumesBusinessSlot = !provider.categories.includes('advertising')
              const available =
                provider.connectable && oauth && (!consumesBusinessSlot || !slotsFull)
              const disabled = !available || oauthBusy !== null || oauthWaiting !== null
              return (
                <button
                  key={provider.providerKey}
                  type="button"
                  className={`source-type source-type--provider${available ? '' : ' is-disabled'}`}
                  data-provider-code={provider.displayName.slice(0, 3).toUpperCase()}
                  disabled={disabled}
                  onClick={() => void startOfficialOAuth(provider)}
                  data-testid={`provider-${provider.providerKey}`}
                >
                  <strong>{provider.displayName}</strong>
                  <span className="aera-muted">
                    {provider.supportedObjects.length > 0
                      ? provider.supportedObjects.slice(0, 3).join(' · ')
                      : provider.categories.join(' · ')}
                  </span>
                  <span className="provider-card__meta">
                    <span className="badge">
                      {provider.connectable
                        ? t('wizard.catalog.beta')
                        : provider.implementationStatus === 'planned'
                          ? t('wizard.catalog.planned')
                          : t('wizard.catalog.setupRequired')}
                    </span>
                    {provider.liveVerification === 'required' && (
                      <span className="provider-card__verification">
                        {t('wizard.catalog.liveVerification')}
                      </span>
                    )}
                  </span>
                  {oauthBusy === provider.providerKey && (
                    <span className="provider-card__action">{t('wizard.catalog.opening')}</span>
                  )}
                  {available && oauthBusy !== provider.providerKey && (
                    <span className="provider-card__action">{t('wizard.catalog.connect')} →</span>
                  )}
                </button>
              )
            })}
          </div>

          {catalog.isLoading && <p className="aera-muted">{t('wizard.catalog.loading')}</p>}
          {catalog.isError && <p className="form-error">{t('errors.generic')}</p>}
          {slotsFull && <p className="form-error">{t('integrations.slotsFull')}</p>}
        </div>
      )}

      {step === 'connection' && (
        <Card title={t('wizard.step.connection')}>
          <div className="form">
            <Field label={t('wizard.displayName')} error={errors['displayName']}>
              <input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={t('wizard.displayNamePlaceholder')}
                data-testid="display-name"
              />
            </Field>
            <Field
              label={t('wizard.baseUrl')}
              error={errors['baseUrl']}
              hint={t('wizard.baseUrlHint')}
            >
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                inputMode="url"
                data-testid="base-url"
              />
            </Field>
            <Field label={t('wizard.authKind')} error={errors['auth.kind']}>
              <select
                value={auth.kind}
                onChange={(e) => {
                  const kind = e.target.value as RestAuthDto['kind']
                  setAuth(kind === 'api_key_header' ? { kind, headerName: 'X-Api-Key' } : { kind })
                  setSecrets({})
                }}
                data-testid="auth-kind"
              >
                <option value="none">{t('wizard.auth.none')}</option>
                <option value="bearer">{t('wizard.auth.bearer')}</option>
                <option value="api_key_header">{t('wizard.auth.api_key_header')}</option>
                <option value="basic">{t('wizard.auth.basic')}</option>
              </select>
            </Field>
            {auth.kind === 'bearer' && (
              <Field label={t('wizard.secret.token')} error={errors['secrets.token']}>
                <input
                  type="password"
                  autoComplete="off"
                  value={secrets.token ?? ''}
                  onChange={(e) => setSecrets({ token: e.target.value })}
                  data-testid="secret-token"
                />
              </Field>
            )}
            {auth.kind === 'api_key_header' && (
              <div className="form-row">
                <Field label={t('wizard.headerName')} error={errors['auth.headerName']}>
                  <input
                    value={auth.headerName}
                    onChange={(e) =>
                      setAuth({ kind: 'api_key_header', headerName: e.target.value })
                    }
                    data-testid="header-name"
                  />
                </Field>
                <Field label={t('wizard.secret.apiKey')} error={errors['secrets.apiKey']}>
                  <input
                    type="password"
                    autoComplete="off"
                    value={secrets.apiKey ?? ''}
                    onChange={(e) => setSecrets({ apiKey: e.target.value })}
                    data-testid="secret-api-key"
                  />
                </Field>
              </div>
            )}
            {auth.kind === 'basic' && (
              <div className="form-row">
                <Field label={t('wizard.secret.username')} error={errors['secrets.username']}>
                  <input
                    autoComplete="off"
                    value={secrets.username ?? ''}
                    onChange={(e) => setSecrets({ ...secrets, username: e.target.value })}
                  />
                </Field>
                <Field label={t('wizard.secret.password')} error={errors['secrets.password']}>
                  <input
                    type="password"
                    autoComplete="off"
                    value={secrets.password ?? ''}
                    onChange={(e) => setSecrets({ ...secrets, password: e.target.value })}
                  />
                </Field>
              </div>
            )}
            <p className="aera-muted note">{t('wizard.secretNote')}</p>
            <details className="advanced">
              <summary>{t('wizard.staticHeaders')}</summary>
              {headers.map((h, i) => (
                <div className="form-row" key={i}>
                  <Field label={t('wizard.headerName')} error={errors[`staticHeaders.${h.name}`]}>
                    <input
                      value={h.name}
                      onChange={(e) =>
                        setHeaders(
                          headers.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)),
                        )
                      }
                    />
                  </Field>
                  <Field label={t('wizard.headerValue')}>
                    <input
                      value={h.value}
                      onChange={(e) =>
                        setHeaders(
                          headers.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)),
                        )
                      }
                    />
                  </Field>
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => setHeaders(headers.filter((_, j) => j !== i))}
                  >
                    {t('wizard.remove')}
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="link-button"
                onClick={() => setHeaders([...headers, { name: '', value: '' }])}
              >
                {t('wizard.addHeader')}
              </button>
              <p className="aera-muted note">{t('wizard.staticHeadersNote')}</p>
            </details>
            <div className="form-row">
              <Field
                label={t('wizard.testPath')}
                hint={t('wizard.testPathHint')}
                error={errors['resources.0.path']}
              >
                <input
                  value={testPath}
                  onChange={(e) => setTestPath(e.target.value)}
                  placeholder="/v1/orders"
                  data-testid="test-path"
                />
              </Field>
            </div>
            <div className="row-gap">
              <button
                type="button"
                className="aera-button aera-button--secondary"
                onClick={() => void testConnection()}
                disabled={busy}
                data-testid="test-connection"
              >
                {t('wizard.testConnection')}
              </button>
              {testResult && (
                <span
                  className={`test-result test-result--${testResult.authAccepted === false || !testResult.reachable ? 'bad' : testResult.authAccepted ? 'good' : 'unknown'}`}
                  data-testid="test-result"
                >
                  {(() => {
                    const code = testResult.code.split(':')[0] ?? testResult.code
                    const key = `test.${code}`
                    const text = t(key, { status: testResult.httpStatus ?? '' })
                    return text === key
                      ? t('test.other', { code, status: testResult.httpStatus ?? '' })
                      : text
                  })()}
                  {testResult.latencyMs !== null && ` · ${testResult.latencyMs} мс`}
                </span>
              )}
            </div>
            <div className="wizard-nav">
              <button type="button" className="link-button" onClick={() => setStep('type')}>
                ← {t('wizard.back')}
              </button>
              <button
                type="button"
                className="aera-button"
                disabled={
                  !displayName.trim() || !testResult?.reachable || testResult.authAccepted === false
                }
                onClick={() => {
                  if (testPath && resources.length === 1 && resources[0]!.path === '/')
                    updateResource(0, {
                      path: testPath,
                      key: slug(testPath.split('/').pop() ?? ''),
                    })
                  setStep('resources')
                }}
                data-testid="to-resources"
              >
                {t('wizard.next')}
              </button>
            </div>
          </div>
        </Card>
      )}

      {step === 'resources' && (
        <Card title={t('wizard.step.resources')}>
          <div className="resource-tabs">
            {resources.map((r, i) => (
              <button
                key={i}
                type="button"
                className={`resource-tab${i === current ? ' is-active' : ''}`}
                onClick={() => setCurrent(i)}
              >
                {r.key || t('wizard.newResource')} · {t(`entity.${r.entityType}`)}
                {r.sample ? ' ✓' : ''}
              </button>
            ))}
            {resources.length < 10 && (
              <button
                type="button"
                className="link-button"
                onClick={() => {
                  setResources([...resources, newResource()])
                  setCurrent(resources.length)
                }}
                data-testid="add-resource"
              >
                + {t('wizard.addResource')}
              </button>
            )}
          </div>
          {(() => {
            const r = resources[current]!
            const p = r.pagination ?? { kind: 'none' }
            const e = (field: string) =>
              errors[`resource.${field}`] ?? errors[`resources.${current}.${field}`]
            const setPagination = (next: RestPaginationDto) =>
              updateResource(current, { pagination: next }, ['sample'])
            return (
              <div className="form">
                <div className="form-row">
                  <Field label={t('wizard.entityType')} error={e('entityType')}>
                    <select
                      value={r.entityType}
                      onChange={(ev) => updateResource(current, { entityType: ev.target.value })}
                      data-testid="entity-type"
                    >
                      {ENTITY_TYPES.map((type) => (
                        <option key={type} value={type}>
                          {t(`entity.${type}`)}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field
                    label={t('wizard.resourcePath')}
                    error={e('path')}
                    hint={t('wizard.resourcePathHint')}
                  >
                    <input
                      value={r.path}
                      onChange={(ev) =>
                        updateResource(current, {
                          path: ev.target.value,
                          key: slug(ev.target.value.split('/').filter(Boolean).pop() ?? ''),
                        })
                      }
                      data-testid="resource-path"
                    />
                  </Field>
                  <Field
                    label={t('wizard.responseRoot')}
                    error={e('responseRoot')}
                    hint={t('wizard.responseRootHint')}
                  >
                    <input
                      value={r.responseRoot ?? ''}
                      onChange={(ev) => updateResource(current, { responseRoot: ev.target.value })}
                      placeholder="data"
                      data-testid="response-root"
                    />
                  </Field>
                </div>
                <div className="form-row">
                  <Field label={t('wizard.pagination')} error={e('pagination.kind')}>
                    <select
                      value={p.kind}
                      onChange={(ev) => {
                        const kind = ev.target.value as RestPaginationDto['kind']
                        setPagination(
                          kind === 'page'
                            ? { kind, pageParam: 'page', sizeParam: 'per_page', firstPage: 1 }
                            : kind === 'offset'
                              ? { kind, offsetParam: 'offset', limitParam: 'limit' }
                              : kind === 'cursor'
                                ? {
                                    kind,
                                    cursorParam: 'cursor',
                                    nextCursorPath: 'next_cursor',
                                    sizeParam: 'limit',
                                  }
                                : { kind: 'none' },
                        )
                      }}
                      data-testid="pagination-kind"
                    >
                      {(['none', 'page', 'offset', 'cursor'] as const).map((k) => (
                        <option key={k} value={k}>
                          {t(`wizard.pagination.${k}`)}
                        </option>
                      ))}
                    </select>
                  </Field>
                  {p.kind === 'page' && (
                    <>
                      <Field label={t('wizard.param.page')} error={e('pagination.pageParam')}>
                        <input
                          value={p.pageParam}
                          onChange={(ev) => setPagination({ ...p, pageParam: ev.target.value })}
                        />
                      </Field>
                      <Field label={t('wizard.param.size')}>
                        <input
                          value={p.sizeParam ?? ''}
                          onChange={(ev) => setPagination({ ...p, sizeParam: ev.target.value })}
                        />
                      </Field>
                    </>
                  )}
                  {p.kind === 'offset' && (
                    <>
                      <Field label={t('wizard.param.offset')} error={e('pagination.offsetParam')}>
                        <input
                          value={p.offsetParam}
                          onChange={(ev) => setPagination({ ...p, offsetParam: ev.target.value })}
                        />
                      </Field>
                      <Field label={t('wizard.param.limit')} error={e('pagination.limitParam')}>
                        <input
                          value={p.limitParam}
                          onChange={(ev) => setPagination({ ...p, limitParam: ev.target.value })}
                        />
                      </Field>
                    </>
                  )}
                  {p.kind === 'cursor' && (
                    <>
                      <Field label={t('wizard.param.cursor')} error={e('pagination.cursorParam')}>
                        <input
                          value={p.cursorParam}
                          onChange={(ev) => setPagination({ ...p, cursorParam: ev.target.value })}
                        />
                      </Field>
                      <Field
                        label={t('wizard.param.nextCursor')}
                        error={e('pagination.nextCursorPath')}
                      >
                        <input
                          value={p.nextCursorPath}
                          onChange={(ev) =>
                            setPagination({ ...p, nextCursorPath: ev.target.value })
                          }
                        />
                      </Field>
                    </>
                  )}
                  <Field
                    label={t('wizard.pageSize')}
                    error={e('pageSize')}
                    hint={t('wizard.pageSizeHint')}
                  >
                    <input
                      type="number"
                      min={1}
                      max={200}
                      value={r.pageSize ?? 50}
                      onChange={(ev) =>
                        updateResource(current, { pageSize: Number(ev.target.value) })
                      }
                    />
                  </Field>
                </div>
                <div className="row-gap">
                  <button
                    type="button"
                    className="aera-button aera-button--secondary"
                    onClick={() => void fetchSample(current)}
                    disabled={busy}
                    data-testid="fetch-sample"
                  >
                    {t('wizard.fetchSample')}
                  </button>
                  {resources.length > 1 && (
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => {
                        setResources(resources.filter((_, i) => i !== current))
                        setCurrent(0)
                      }}
                    >
                      {t('wizard.removeResource')}
                    </button>
                  )}
                </div>
                {r.sample && r.sample.records.length === 0 && (
                  <div className="form-error">
                    {r.sample.rootCandidates.length > 0 ? (
                      <>
                        {t('wizard.rootNotFound')}{' '}
                        {r.sample.rootCandidates.map((c) => (
                          <button
                            key={c}
                            type="button"
                            className="link-button"
                            onClick={() => updateResource(current, { responseRoot: c })}
                          >
                            {c || t('wizard.bodyIsArray')}
                          </button>
                        ))}
                      </>
                    ) : (
                      t('wizard.sampleEmpty')
                    )}
                  </div>
                )}
                {r.sample && r.sample.records.length > 0 && (
                  <div className="sample" data-testid="sample-fields">
                    <p className="aera-muted">
                      {t('wizard.sampleSummary', { count: r.sample.recordCount })}
                      {r.sample.hasMore ? ` · ${t('wizard.sampleMore')}` : ''}
                    </p>
                    <table className="aera-table">
                      <thead>
                        <tr>
                          <th>{t('wizard.field')}</th>
                          <th>{t('wizard.fieldType')}</th>
                          <th>{t('wizard.example')}</th>
                          <th className="num">{t('wizard.presence')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {r.sample.fields.slice(0, 40).map((f) => (
                          <tr key={f.path}>
                            <td>
                              <code>{f.path}</code>
                            </td>
                            <td>{f.type}</td>
                            <td className="truncate">{f.example ?? '—'}</td>
                            <td className="num">{Math.round(f.presence * 100)}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <details className="advanced">
                      <summary>{t('wizard.rawPreview')}</summary>
                      <pre className="raw-json">
                        {JSON.stringify(r.sample.records.slice(0, 3), null, 2)}
                      </pre>
                    </details>
                  </div>
                )}
              </div>
            )
          })()}
          <div className="wizard-nav">
            <button type="button" className="link-button" onClick={() => setStep('connection')}>
              ← {t('wizard.back')}
            </button>
            <button
              type="button"
              className="aera-button"
              disabled={resources.some((r) => !r.sample || r.sample.records.length === 0)}
              onClick={() => setStep('mapping')}
              data-testid="to-mapping"
            >
              {t('wizard.next')}
            </button>
          </div>
        </Card>
      )}

      {step === 'mapping' && (
        <Card title={t('wizard.step.mapping')}>
          <p className="aera-muted">{t('wizard.mappingIntro')}</p>
          {resources.map((r, index) => {
            const fields = r.sample?.fields ?? []
            const map = fieldMaps[r.key] ?? {}
            const type = r.entityType as EntityType
            const allowed = FIELDS_BY_TYPE[type] ?? []
            const operational = map.operational ?? defaultOperationalMap(r.key)
            const code = (field: string) => issueCode(r.key, field)
            const rows = xrefs[r.key] ?? []
            return (
              <section key={r.key} className="mapping-section" data-testid={`mapping-${r.key}`}>
                <h3>
                  {r.key} → {t(`entity.${r.entityType}`)}
                </h3>
                <div className="form-row">
                  <Field
                    label={t('map.externalId')}
                    error={code('idPath') ?? errors[`resources.${index}.idPath`]}
                  >
                    <PathSelect
                      value={r.idPath}
                      fields={fields}
                      optional={false}
                      onChange={(v) => updateResource(index, { idPath: v ?? '' })}
                      testId={`map-${r.key}-id`}
                    />
                  </Field>
                  <Field label={t('map.createdAt')} error={code('createdAtPath')}>
                    <PathSelect
                      value={r.createdAtPath}
                      fields={fields}
                      onChange={(v) =>
                        v
                          ? updateResource(index, { createdAtPath: v })
                          : updateResource(index, {}, ['createdAtPath'])
                      }
                      testId={`map-${r.key}-created`}
                    />
                  </Field>
                  <Field label={t('map.updatedAt')} error={code('updatedAtPath')}>
                    <PathSelect
                      value={r.updatedAtPath}
                      fields={fields}
                      onChange={(v) =>
                        v
                          ? updateResource(index, { updatedAtPath: v })
                          : updateResource(index, {}, ['updatedAtPath'])
                      }
                    />
                  </Field>
                </div>
                {allowed.includes('amount') && (
                  <div className="form-row">
                    <Field
                      label={t(type === 'payment' ? 'map.paidAmount' : 'map.expectedAmount')}
                      error={code('amount')}
                    >
                      <PathSelect
                        value={map.amount?.path}
                        fields={fields}
                        onChange={(v) =>
                          setMap(r.key, {
                            amount: v ? { path: v, unit: map.amount?.unit ?? 'major' } : undefined,
                          })
                        }
                        testId={`map-${r.key}-amount`}
                      />
                    </Field>
                    <Field label={t('map.unit')}>
                      <select
                        value={map.amount?.unit ?? 'major'}
                        disabled={!map.amount}
                        onChange={(e) =>
                          map.amount &&
                          setMap(r.key, {
                            amount: { ...map.amount, unit: e.target.value as 'major' | 'minor' },
                          })
                        }
                      >
                        <option value="major">{t('map.unit.major')}</option>
                        <option value="minor">{t('map.unit.minor')}</option>
                      </select>
                    </Field>
                    <Field label={t('map.currency')} error={code('currency')}>
                      <select
                        value={
                          map.currency
                            ? 'fixed' in map.currency
                              ? `fixed:${map.currency.fixed}`
                              : `path:${map.currency.path}`
                            : ''
                        }
                        onChange={(e) => {
                          const [kind, value] = e.target.value.split(/:(.*)/) as [string, string]
                          setMap(r.key, {
                            currency: !e.target.value
                              ? undefined
                              : kind === 'fixed'
                                ? { fixed: value }
                                : { path: value },
                          })
                        }}
                        data-testid={`map-${r.key}-currency`}
                      >
                        <option value="">{t('wizard.notMapped')}</option>
                        <option value={`fixed:${workspace.baseCurrency}`}>
                          {t('map.currencyFixed', { currency: workspace.baseCurrency })}
                        </option>
                        {fields.map((f) => (
                          <option key={f.path} value={`path:${f.path}`}>
                            {f.path} {f.example !== null ? `— ${f.example}` : ''}
                          </option>
                        ))}
                      </select>
                    </Field>
                  </div>
                )}
                <div className="form-row">
                  {allowed.includes('status') && (
                    <Field label={t('map.status')} error={code('status')}>
                      <PathSelect
                        value={map.status?.path}
                        fields={fields}
                        onChange={(v) => setMap(r.key, { status: v ? { path: v } : undefined })}
                        testId={`map-${r.key}-status`}
                      />
                    </Field>
                  )}
                  {allowed.includes('label') && (
                    <Field label={t('map.label')} hint={t('map.labelHint')} error={code('label')}>
                      <PathSelect
                        value={map.label?.path}
                        fields={fields}
                        onChange={(v) => setMap(r.key, { label: v ? { path: v } : undefined })}
                      />
                    </Field>
                  )}
                  {(['customer', 'lead', 'outcome'] as const)
                    .filter((role) => allowed.includes(role))
                    .map((role) => {
                      const targets = resources.filter(
                        (x) => x.key !== r.key && RELATION_TARGET[role](x.entityType),
                      )
                      const rule = map.relations?.[role]
                      if (targets.length === 0) return null
                      return (
                        <Field
                          key={role}
                          label={t(`map.relation.${role}`)}
                          error={code(`relations.${role}`)}
                        >
                          <div className="inline-pair">
                            <PathSelect
                              value={rule?.path}
                              fields={fields}
                              onChange={(v) => {
                                const relations = { ...(map.relations ?? {}) }
                                if (v)
                                  relations[role] = {
                                    path: v,
                                    target: rule?.target ?? targets[0]!.key,
                                  }
                                else delete relations[role]
                                setMap(r.key, {
                                  relations: Object.keys(relations).length ? relations : undefined,
                                })
                              }}
                            />
                            <select
                              value={rule?.target ?? targets[0]!.key}
                              disabled={!rule}
                              onChange={(e) =>
                                rule &&
                                setMap(r.key, {
                                  relations: {
                                    ...(map.relations ?? {}),
                                    [role]: { ...rule, target: e.target.value },
                                  },
                                })
                              }
                            >
                              {targets.map((x) => (
                                <option key={x.key} value={x.key}>
                                  {x.key}
                                </option>
                              ))}
                            </select>
                          </div>
                        </Field>
                      )
                    })}
                </div>
                {allowed.includes('confirmed') && (
                  <div className="form-row">
                    <Field
                      label={t('map.confirmed')}
                      hint={t('map.confirmedHint')}
                      error={code('confirmed')}
                    >
                      <select
                        value={
                          !map.confirmed
                            ? ''
                            : 'always' in map.confirmed
                              ? '__always'
                              : map.confirmed.path
                        }
                        onChange={(e) => {
                          const v = e.target.value
                          setMap(r.key, {
                            confirmed: !v
                              ? undefined
                              : v === '__always'
                                ? { always: true }
                                : { path: v, values: [] },
                          })
                        }}
                        data-testid={`map-${r.key}-confirmed`}
                      >
                        <option value="">{t('wizard.choosePath')}</option>
                        <option value="__always">{t('map.confirmedAlways')}</option>
                        {fields.map((f) => (
                          <option key={f.path} value={f.path}>
                            {f.path} {f.example !== null ? `— ${f.example}` : ''}
                          </option>
                        ))}
                      </select>
                    </Field>
                    {map.confirmed && 'path' in map.confirmed && (
                      <Field
                        label={t('map.confirmedValues')}
                        hint={t('map.valuesHint')}
                        error={errors[`fieldMaps.${r.key}.confirmed.values`]}
                      >
                        <input
                          value={map.confirmed.values.join(', ')}
                          onChange={(e) =>
                            setMap(r.key, {
                              confirmed: {
                                path: (map.confirmed as { path: string }).path,
                                values: e.target.value
                                  .split(',')
                                  .map((s) => s.trim())
                                  .filter(Boolean),
                              },
                            })
                          }
                          data-testid={`map-${r.key}-confirmed-values`}
                        />
                      </Field>
                    )}
                    <Field label={t('map.refund')} hint={t('map.refundHint')}>
                      <div className="inline-pair">
                        <PathSelect
                          value={map.refund?.path}
                          fields={fields}
                          onChange={(v) =>
                            setMap(r.key, {
                              refund: v ? { path: v, values: map.refund?.values ?? [] } : undefined,
                            })
                          }
                        />
                        <input
                          value={map.refund?.values.join(', ') ?? ''}
                          disabled={!map.refund}
                          placeholder="refund"
                          onChange={(e) =>
                            map.refund &&
                            setMap(r.key, {
                              refund: {
                                ...map.refund,
                                values: e.target.value
                                  .split(',')
                                  .map((s) => s.trim())
                                  .filter(Boolean),
                              },
                            })
                          }
                        />
                      </div>
                    </Field>
                  </div>
                )}
                {allowed.includes('operational') && (
                  <div className="operational-mapping">
                    <div className="form-row">
                      <Field label={t('map.signalKind')} error={code('operational.kind')}>
                        <select
                          value={'fixed' in operational.kind ? operational.kind.fixed : 'metric'}
                          onChange={(e) =>
                            setMap(r.key, {
                              operational: {
                                ...operational,
                                kind: {
                                  fixed: e.target.value as 'metric' | 'deployment' | 'incident',
                                },
                              },
                            })
                          }
                        >
                          {(['metric', 'deployment', 'incident'] as const).map((kind) => (
                            <option key={kind} value={kind}>
                              {t(`map.signalKind.${kind}`)}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field label={t('map.signalKey')} error={code('operational.signalKey')}>
                        <input
                          value={
                            'fixed' in operational.signalKey ? operational.signalKey.fixed : r.key
                          }
                          onChange={(e) =>
                            setMap(r.key, {
                              operational: {
                                ...operational,
                                signalKey: { fixed: e.target.value },
                              },
                            })
                          }
                        />
                      </Field>
                      <Field label={t('map.signalUnit')} error={code('operational.unit')}>
                        <select
                          value={'fixed' in operational.unit ? operational.unit.fixed : 'count'}
                          onChange={(e) =>
                            setMap(r.key, {
                              operational: {
                                ...operational,
                                unit: {
                                  fixed: e.target.value as
                                    'ratio' | 'milliseconds' | 'count' | 'bytes' | 'event',
                                },
                              },
                            })
                          }
                        >
                          {(['ratio', 'milliseconds', 'count', 'bytes', 'event'] as const).map(
                            (unit) => (
                              <option key={unit} value={unit}>
                                {t(`operationalUnit.${unit}`)}
                              </option>
                            ),
                          )}
                        </select>
                      </Field>
                    </div>
                    {(
                      [
                        ['value', 'map.signalValue'],
                        ['baselineValue', 'map.signalBaseline'],
                        ['changeRatio', 'map.signalChangeRatio'],
                        ['service', 'map.signalService'],
                        ['environment', 'map.signalEnvironment'],
                        ['deploymentVersion', 'map.signalDeploymentVersion'],
                        ['severity', 'map.signalSeverity'],
                        ['endedAt', 'map.signalEndedAt'],
                      ] as const
                    ).map(([field, label]) => (
                      <Field key={field} label={t(label)} error={code(`operational.${field}`)}>
                        <PathSelect
                          value={operational[field]?.path}
                          fields={fields}
                          onChange={(v) =>
                            setMap(r.key, {
                              operational: {
                                ...operational,
                                [field]: v ? { path: v } : undefined,
                              },
                            })
                          }
                        />
                      </Field>
                    ))}
                  </div>
                )}
                {allowed.includes('links') && (
                  <div className="xrefs">
                    <div className="aera-muted">{t('map.links')}</div>
                    {rows.map((row, i) => (
                      <div className="form-row" key={i}>
                        <Field
                          label={t('map.linkField')}
                          error={code(`crossReferences.${row.field}`)}
                        >
                          <PathSelect
                            value={row.path}
                            fields={fields}
                            onChange={(v) => {
                              const next = [...rows]
                              next[i] = { ...row, path: v ?? '', field: row.field || slug(v ?? '') }
                              setXrefs({ ...xrefs, [r.key]: next })
                            }}
                            testId={`map-${r.key}-link-path`}
                          />
                        </Field>
                        <Field label={t('map.linkTarget')} error={errors[`links.${i}`]}>
                          <select
                            value={row.target}
                            onChange={(e) => {
                              const next = [...rows]
                              next[i] = { ...row, target: e.target.value }
                              setXrefs({ ...xrefs, [r.key]: next })
                            }}
                            data-testid={`map-${r.key}-link-target`}
                          >
                            <option value="">{t('map.linkNone')}</option>
                            {linkTargets.map((target) => (
                              <option key={target.value} value={target.value}>
                                {target.label}
                              </option>
                            ))}
                          </select>
                        </Field>
                        <button
                          type="button"
                          className="link-button"
                          onClick={() =>
                            setXrefs({ ...xrefs, [r.key]: rows.filter((_, j) => j !== i) })
                          }
                        >
                          {t('wizard.remove')}
                        </button>
                      </div>
                    ))}
                    {linkTargets.length > 0 ? (
                      <button
                        type="button"
                        className="link-button"
                        onClick={() =>
                          setXrefs({
                            ...xrefs,
                            [r.key]: [...rows, { field: '', path: '', target: '' }],
                          })
                        }
                        data-testid={`map-${r.key}-add-link`}
                      >
                        + {t('map.addLink')}
                      </button>
                    ) : (
                      <p className="aera-muted note">{t('map.linksLater')}</p>
                    )}
                  </div>
                )}
                {validation?.issues
                  .filter((i) => i.resource === r.key && i.field === 'sample')
                  .map((i) => (
                    <FieldError key={i.code} code={i.code} />
                  ))}
              </section>
            )
          })}
          <div className="wizard-nav">
            <button type="button" className="link-button" onClick={() => setStep('resources')}>
              ← {t('wizard.back')}
            </button>
            <button
              type="button"
              className="aera-button"
              disabled={busy || resources.some((r) => !r.idPath)}
              onClick={() => void validate('statuses')}
              data-testid="validate-mapping"
            >
              {t('wizard.validate')}
            </button>
          </div>
        </Card>
      )}

      {step === 'statuses' && validation && (
        <Card title={t('wizard.step.statuses')}>
          {Object.keys(validation.statuses).length === 0 ? (
            <p className="aera-muted">{t('wizard.noStatuses')}</p>
          ) : (
            Object.entries(validation.statuses).map(([type, natives]) => (
              <section key={type} className="mapping-section">
                <h3>{t(`entity.${type}`)}</h3>
                <table className="aera-table">
                  <thead>
                    <tr>
                      <th>{t('map.nativeStatus')}</th>
                      <th>{t('map.canonicalState')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {natives.map((native) => (
                      <tr key={native}>
                        <td>
                          <code>{native}</code>
                        </td>
                        <td>
                          <select
                            value={statusMaps[type]?.[native] ?? ''}
                            onChange={(e) => {
                              const byType = { ...(statusMaps[type] ?? {}) }
                              if (e.target.value) byType[native] = e.target.value as OutcomeState
                              else delete byType[native]
                              setStatusMaps({ ...statusMaps, [type]: byType })
                            }}
                            data-testid={`status-${type}-${native}`}
                          >
                            <option value="">{t('map.unmapped')}</option>
                            {(MAPPABLE_STATES[type as CanonicalType] ?? []).map((s) => (
                              <option key={s} value={s}>
                                {t(`state.${s}`)}
                              </option>
                            ))}
                          </select>
                          <FieldError code={issueCode(type, `statusMaps.${native}`)} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            ))
          )}
          <p className="aera-muted note">{t('wizard.statusNote')}</p>
          <div className="wizard-nav">
            <button type="button" className="link-button" onClick={() => setStep('mapping')}>
              ← {t('wizard.back')}
            </button>
            <button
              type="button"
              className="aera-button"
              disabled={busy}
              onClick={() => void validate('review')}
              data-testid="to-review"
            >
              {t('wizard.next')}
            </button>
          </div>
        </Card>
      )}

      {step === 'review' && validation && (
        <Card title={t('wizard.step.review')}>
          <div className="kv">
            <span>{t('wizard.displayName')}</span>
            <strong>{displayName}</strong>
            <span>{t('wizard.baseUrl')}</span>
            <strong>{baseUrl}</strong>
            <span>{t('wizard.authKind')}</span>
            <strong>
              {t(`wizard.auth.${auth.kind}`)}
              {auth.kind === 'none' ? '' : ' · ••••••'}
            </strong>
            <span>{t('wizard.step.resources')}</span>
            <strong>
              {resources.map((r) => `${r.key} → ${t(`entity.${r.entityType}`)}`).join(', ')}
            </strong>
            <span>{t('integrations.capabilities')}</span>
            <strong>
              {(Object.entries(validation.capabilities) as Array<[string, unknown]>)
                .filter(([k, v]) => v === true && t(`capability.${k}`) !== `capability.${k}`)
                .map(([k]) => t(`capability.${k}`))
                .join(', ')}
            </strong>
            <span>{t('wizard.history')}</span>
            <strong>{t('wizard.historyValue')}</strong>
          </div>
          {validation.capabilities.expectedValue && !validation.capabilities.verifiedRevenue && (
            <p className="note">{t('wizard.expectedOnlyNote')}</p>
          )}
          {validation.issues.filter((i) => i.severity === 'warning').length > 0 && (
            <ul className="warnings">
              {validation.issues
                .filter((i) => i.severity === 'warning')
                .map((i) => (
                  <li key={`${i.resource}.${i.field}.${i.code}`}>
                    {i.resource} · {i.field}: {t(`field.${i.code}`)}
                  </li>
                ))}
            </ul>
          )}
          <table className="aera-table" data-testid="preview">
            <thead>
              <tr>
                <th>{t('wizard.resource')}</th>
                <th>{t('map.externalId')}</th>
                <th className="num">{t('map.amount')}</th>
                <th>{t('map.status')}</th>
                <th>{t('map.date')}</th>
              </tr>
            </thead>
            <tbody>
              {validation.preview.map((row, i) => (
                <tr key={i}>
                  <td>{row.resource}</td>
                  <td>{row.externalId ?? '—'}</td>
                  <td className="num">
                    {row.amountMinor !== null && row.currency
                      ? new Intl.NumberFormat('ru-RU', {
                          style: 'currency',
                          currency: row.currency,
                        }).format(row.amountMinor / 100)
                      : '—'}
                  </td>
                  <td>
                    {row.nativeStatus ?? '—'}
                    {row.state && ` → ${t(`state.${row.state}`)}`}
                    {row.confirmed !== null &&
                      ` · ${row.confirmed ? t('map.isConfirmed') : t('map.notConfirmed')}`}
                  </td>
                  <td>
                    {row.occurredAt ? new Date(row.occurredAt).toLocaleDateString('ru-RU') : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="wizard-nav">
            <button type="button" className="link-button" onClick={() => setStep('statuses')}>
              ← {t('wizard.back')}
            </button>
            <button
              type="button"
              className="aera-button"
              disabled={busy || !validation.valid}
              onClick={() => void activate()}
              data-testid="activate"
            >
              {t('wizard.activate')}
            </button>
          </div>
          {Object.entries(errors)
            .filter(([k]) => k !== '_')
            .map(([k, v]) => (
              <div key={k} className="form-error">
                {k}: {t(`field.${v}`)}
              </div>
            ))}
        </Card>
      )}

      {step === 'progress' && activated && <Progress activated={activated} />}
    </div>
  )
}
