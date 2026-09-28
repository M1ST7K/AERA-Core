import {
  Button,
  Card,
  EmptyState,
  channelLabel,
  formatCount,
  formatMoneyMinor,
  formatRatio,
  useI18n,
} from '@aera/ui'
import type { AlertDto, InsightDto, InvestigationDto } from '@aera/contracts'
import { useState, type FormEvent } from 'react'
import {
  useAcknowledgeAlert,
  useAlerts,
  useAskAera,
  useCreateInvestigation,
  useInsights,
  useInvestigations,
  useResolveAlert,
} from '../queries'
import { useWorkspace } from '../state'
import { InsightItem, PageHeader, QueryView } from './common'

function AskAeraPanel() {
  const { t, locale } = useI18n()
  const { workspace } = useWorkspace()
  const mutation = useAskAera()
  const [question, setQuestion] = useState('')
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const value = question.trim()
    if (value) mutation.mutate(value)
  }
  const response = mutation.data
  const metric = response?.evidence?.metric

  return (
    <section className="ask-aera">
      <div className="ask-aera__head">
        <div>
          <span>{t('ask.eyebrow')}</span>
          <h2>{t('ask.title')}</h2>
        </div>
        <p>{t('ask.description')}</p>
      </div>
      <form className="ask-aera__form" onSubmit={submit}>
        <input
          value={question}
          maxLength={500}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder={t('ask.placeholder')}
          aria-label={t('ask.question')}
        />
        <Button type="submit" disabled={mutation.isPending || question.trim().length === 0}>
          {mutation.isPending ? t('ask.working') : t('ask.submit')}
        </Button>
      </form>
      {mutation.isError && <p role="alert">{t('errors.generic')}</p>}
      {response && (
        <div className={`ask-aera__answer ask-aera__answer--${response.status}`} aria-live="polite">
          <strong>
            {t(response.answerKey, {
              ...response.params,
              metric: metric ? t(`metric.${metric.key}`) : t('ask.metricUnknown'),
            })}
          </strong>
          {response.narrative && (
            <div className="ask-aera__narrative">
              <span>{t('ask.narrative')}</span>
              <p>{response.narrative.text}</p>
              <small>
                {t('ask.narrativeMeta', {
                  model: response.narrative.model,
                  version: response.narrative.promptVersion,
                })}
              </small>
            </div>
          )}
          {metric && response.status !== 'unsupported' && (
            <div className="ask-aera__metric">
              <span>{t(`metric.${metric.key}`)}</span>
              <b>
                <EvidenceValue
                  unit={metric.unit}
                  value={metric.value}
                  currency={metric.currency ?? workspace.baseCurrency}
                />
              </b>
              <small>{t(`trust.${metric.trust}`)}</small>
              {response.plan.compare && (
                <span className="ask-aera__comparison">
                  {t('ask.comparison')}:{' '}
                  <EvidenceValue
                    unit={metric.unit}
                    value={metric.comparisonValue}
                    currency={metric.currency ?? workspace.baseCurrency}
                  />
                  {metric.change !== null && ` (${formatRatio(metric.change, locale)})`}
                </span>
              )}
            </div>
          )}
          {response.evidence && response.evidence.data.length > 0 && (
            <div className="ask-aera__rows">
              {response.evidence.data.map((row) => (
                <div key={row.dimensions.acquisition_channel}>
                  <span>{channelLabel(row.dimensions.acquisition_channel ?? '', t)}</span>
                  <b>
                    <EvidenceValue
                      unit={response.evidence!.metric.unit}
                      value={row.value}
                      currency={response.evidence!.metric.currency ?? workspace.baseCurrency}
                    />
                  </b>
                </div>
              ))}
            </div>
          )}
          {response.evidence && response.evidence.series.length > 0 && (
            <div className="ask-aera__series" aria-label={t('ask.series')}>
              {response.evidence.series.map((point) => (
                <div key={point.at}>
                  <time dateTime={point.at}>
                    {new Intl.DateTimeFormat(locale, { dateStyle: 'short' }).format(
                      new Date(`${point.at}T00:00:00.000Z`),
                    )}
                  </time>
                  <b>
                    <EvidenceValue
                      unit={response.evidence!.metric.unit}
                      value={point.value}
                      currency={response.evidence!.metric.currency ?? workspace.baseCurrency}
                    />
                  </b>
                </div>
              ))}
            </div>
          )}
          {response.dataQuality && (
            <div className="ask-aera__details">
              {response.dataQuality.issues.length === 0 ? (
                <span>{t('ask.dataQualityClean')}</span>
              ) : (
                response.dataQuality.issues.slice(0, 5).map((issue) => (
                  <div key={issue.id}>
                    <strong>{t(issue.messageKey, issue.messageParams)}</strong>
                    <small>{t(`severity.${issue.severity}`)}</small>
                  </div>
                ))
              )}
            </div>
          )}
          {response.connections && (
            <div className="ask-aera__details">
              {response.connections.connections.map((connection) => (
                <div key={connection.id}>
                  <strong>{connection.displayName}</strong>
                  <small>
                    {t(`sync.${connection.syncState}`)}
                    {connection.stale ? ` · ${t('ask.stale')}` : ''}
                  </small>
                </div>
              ))}
            </div>
          )}
          {response.investigation && <InvestigationPanel investigation={response.investigation} />}
          {response.citations.map((citation) => (
            <p className="ask-aera__citation" key={citation.metricKey}>
              {t('ask.citation', {
                time: new Intl.DateTimeFormat(locale, {
                  dateStyle: 'short',
                  timeStyle: 'short',
                }).format(new Date(citation.calculatedAt)),
                sources: citation.provenance.length,
              })}
            </p>
          ))}
        </div>
      )}
    </section>
  )
}

function EvidenceValue({
  unit,
  value,
  currency,
}: {
  unit: InsightDto['evidence'][number]['unit']
  value: number | null
  currency: string
}) {
  const { locale } = useI18n()
  if (unit === 'money') return <>{formatMoneyMinor(value, currency, locale)}</>
  if (unit === 'ratio') return <>{formatRatio(value, locale)}</>
  return <>{formatCount(value, locale)}</>
}

function AlertsPanel() {
  const { t, locale } = useI18n()
  const { workspace } = useWorkspace()
  const query = useAlerts()
  const acknowledge = useAcknowledgeAlert()
  const resolve = useResolveAlert()

  const busy = (mutation: typeof acknowledge | typeof resolve, alert: AlertDto) =>
    mutation.isPending && mutation.variables?.id === alert.id

  return (
    <QueryView query={query}>
      {(data) => {
        const active = data.alerts.filter((alert) => alert.status !== 'resolved')
        return (
          <section className="alerts-panel" aria-label={t('alerts.title')}>
            <div className="alerts-panel__head">
              <div>
                <span>{t('alerts.eyebrow')}</span>
                <h2>{t('alerts.title')}</h2>
              </div>
              <small>
                {t('alerts.summary', { alerts: active.length, rules: data.rules.length })}
              </small>
            </div>

            {active.length === 0 ? (
              <p className="alerts-panel__empty">{t('alerts.empty')}</p>
            ) : (
              <div className="alerts-panel__list">
                {active.map((alert) => (
                  <article className={`alert-row alert-row--${alert.severity}`} key={alert.id}>
                    <div className="alert-row__main">
                      <div className="alert-row__meta">
                        <span>{t(`alert.kind.${alert.kind}`)}</span>
                        <span>{t(`alert.status.${alert.status}`)}</span>
                        <time dateTime={alert.firstTriggeredAt}>
                          {new Intl.DateTimeFormat(locale, {
                            dateStyle: 'short',
                            timeStyle: 'short',
                          }).format(new Date(alert.firstTriggeredAt))}
                        </time>
                      </div>
                      <strong>{t(alert.titleKey, alert.params)}</strong>
                      <div className="alert-row__delivery">
                        {alert.deliveries.map((delivery) => (
                          <span key={delivery.destinationId}>
                            {t(`alert.channel.${delivery.channel}`)} ·{' '}
                            {t(`alert.delivery.${delivery.status}`)}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="alert-row__actions">
                      {alert.status === 'open' && (
                        <Button
                          disabled={busy(acknowledge, alert)}
                          onClick={() => acknowledge.mutate(alert)}
                        >
                          {t('alerts.acknowledge')}
                        </Button>
                      )}
                      {workspace.role !== 'viewer' && alert.status !== 'resolved' && (
                        <button
                          className="alert-row__resolve"
                          disabled={busy(resolve, alert)}
                          onClick={() => resolve.mutate(alert)}
                          type="button"
                        >
                          {t('alerts.resolve')}
                        </button>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
            {(acknowledge.isError || resolve.isError) && (
              <p className="alerts-panel__error" role="alert">
                {t('errors.generic')}
              </p>
            )}
          </section>
        )
      }}
    </QueryView>
  )
}

function AffectedSummary({ insight }: { insight: InsightDto }) {
  const { t } = useI18n()
  const channels = insight.affected
    .filter((item) => item.kind === 'channel')
    .map((item) => channelLabel(item.id, t))
  const metrics = insight.affected
    .filter((item) => item.kind === 'metric')
    .map((item) => t(`metric.${item.id}`))
  const connections = insight.affected.filter((item) => item.kind === 'connection').length

  if (channels.length === 0 && metrics.length === 0 && connections === 0) return null

  return (
    <div className="insight-affected">
      <span>{t('insights.affected')}</span>
      {metrics.map((metric) => (
        <em key={`metric-${metric}`}>{metric}</em>
      ))}
      {channels.map((channel) => (
        <em key={`channel-${channel}`}>{channel}</em>
      ))}
      {connections > 0 && <em>{t('insights.connectionsAffected', { count: connections })}</em>}
    </div>
  )
}

function InsightEvidence({ insight, currency }: { insight: InsightDto; currency: string }) {
  const { t } = useI18n()
  const evidence = insight.evidence.filter(
    (item) => item.current !== null || item.comparison !== null,
  )
  if (evidence.length === 0) return null
  return (
    <div className="insight-evidence-grid" aria-label={t('insights.evidence')}>
      {evidence.map((e, i) => (
        <div className="insight-evidence-item" key={`${e.metricKey}-${i}`}>
          <span>{t(`metric.${e.metricKey}`)}</span>
          <div className="insight-evidence-values">
            <strong>
              <EvidenceValue unit={e.unit} value={e.current} currency={currency} />
            </strong>
            <small>←</small>
            <span>
              <EvidenceValue unit={e.unit} value={e.comparison} currency={currency} />
            </span>
          </div>
        </div>
      ))}
    </div>
  )
}

function InvestigationPanel({ investigation }: { investigation: InvestigationDto }) {
  const { t, locale } = useI18n()
  const { workspace } = useWorkspace()
  const metricEvidence = investigation.evidence.filter(
    (item): item is Extract<InvestigationDto['evidence'][number], { kind: 'metric' }> =>
      item.kind === 'metric',
  )
  const signals = investigation.evidence.filter(
    (item): item is Extract<InvestigationDto['evidence'][number], { kind: 'operational_signal' }> =>
      item.kind === 'operational_signal',
  )

  return (
    <div className="investigation-panel" aria-live="polite">
      <div className="investigation-panel__summary">
        <strong>{t('investigations.created')}</strong>
        <span>
          {t('investigations.confidence')}:{' '}
          {t(`investigations.confidence.${investigation.confidence}`)}
        </span>
      </div>
      {investigation.hypotheses.length > 0 && (
        <p className="investigation-panel__caveat">{t('investigations.temporalCaveat')}</p>
      )}
      {investigation.hypotheses.length > 0 && (
        <section className="investigation-section">
          <h3>{t('investigations.candidates')}</h3>
          <div className="investigation-candidates">
            {investigation.hypotheses.map((hypothesis, index) => (
              <div key={`${hypothesis.key}-${index}`}>
                <span>
                  {hypothesis.candidateMetricKey
                    ? t(`metric.${hypothesis.candidateMetricKey}`)
                    : hypothesis.key.split(':').slice(1).join(':')}
                </span>
                <strong>
                  {t(`investigations.strength.${hypothesis.evidenceStrength ?? 'weak'}`)}
                </strong>
                {hypothesis.relationship && (
                  <small>{t(`investigations.relationship.${hypothesis.relationship}`)}</small>
                )}
                <small>
                  {t('investigations.evidenceScore', {
                    score: Math.round((hypothesis.evidenceScore ?? 0) * 100),
                  })}
                  {hypothesis.rank !== undefined ? ` · #${hypothesis.rank}` : ''}
                </small>
                {hypothesis.relativeMovement !== undefined && (
                  <small>
                    {t('investigations.relativeMovement', {
                      percent: Math.round(hypothesis.relativeMovement * 100),
                    })}
                  </small>
                )}
                {hypothesis.correlationCoefficient !== undefined && (
                  <small>
                    {t('investigations.correlation', {
                      coefficient: hypothesis.correlationCoefficient.toFixed(2),
                      samples: hypothesis.sampleSize ?? 0,
                    })}
                  </small>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
      {metricEvidence.length > 0 && (
        <section className="investigation-section">
          <h3>{t('investigations.observed')}</h3>
          <div className="investigation-metrics">
            {metricEvidence.map((evidence, index) => (
              <div className="investigation-metric" key={`${evidence.metricKey}-${index}`}>
                <span>{t(`metric.${evidence.metricKey}`)}</span>
                <strong>
                  <EvidenceValue
                    unit={evidence.unit}
                    value={evidence.current}
                    currency={investigation.estimatedImpact?.currency ?? workspace.baseCurrency}
                  />
                </strong>
                <small>{t('investigations.baseline')}</small>
                <span>
                  <EvidenceValue
                    unit={evidence.unit}
                    value={evidence.comparison}
                    currency={investigation.estimatedImpact?.currency ?? workspace.baseCurrency}
                  />
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
      {investigation.estimatedImpact && (
        <section className="investigation-section investigation-impact">
          <h3>
            {t(
              investigation.estimatedImpact.method === 'observed_delta'
                ? 'investigations.observedImpact'
                : 'investigations.estimatedImpact',
            )}
          </h3>
          <strong>
            <EvidenceValue
              unit={investigation.estimatedImpact.unit}
              value={investigation.estimatedImpact.min}
              currency={investigation.estimatedImpact.currency ?? workspace.baseCurrency}
            />
            {investigation.estimatedImpact.min !== investigation.estimatedImpact.max && (
              <>
                {' — '}
                <EvidenceValue
                  unit={investigation.estimatedImpact.unit}
                  value={investigation.estimatedImpact.max}
                  currency={investigation.estimatedImpact.currency ?? workspace.baseCurrency}
                />
              </>
            )}
          </strong>
          <span>{t(`metric.${investigation.estimatedImpact.metricKey}`)}</span>
        </section>
      )}
      {signals.length > 0 && (
        <div className="investigation-signals">
          {signals.map((signal) => (
            <div className="investigation-signal" key={signal.recordId}>
              <div>
                <strong>{signal.signalKey}</strong>
                <span>
                  {[signal.service, signal.environment].filter(Boolean).join(' · ') ||
                    t('investigations.technicalSource')}
                </span>
              </div>
              <div className="investigation-signal__value">
                {signal.value === null
                  ? '—'
                  : new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(
                      signal.value,
                    )}
                <small>{t(`operationalUnit.${signal.unit}`)}</small>
              </div>
              <time dateTime={signal.occurredAt}>
                {new Intl.DateTimeFormat(locale, {
                  dateStyle: 'short',
                  timeStyle: 'short',
                }).format(new Date(signal.occurredAt))}
              </time>
            </div>
          ))}
        </div>
      )}
      {investigation.recommendations.length > 0 && (
        <section className="investigation-section">
          <h3>{t('investigations.recommendations')}</h3>
          <ul className="investigation-recommendations">
            {investigation.recommendations.map((recommendation) => (
              <li key={recommendation}>{t(`investigations.recommendation.${recommendation}`)}</li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

function InvestigationAction({ insight }: { insight: InsightDto }) {
  const { t } = useI18n()
  const mutation = useCreateInvestigation()
  const [investigation, setInvestigation] = useState<InvestigationDto | null>(null)

  return (
    <div className="investigation-action">
      <Button
        type="button"
        variant="secondary"
        disabled={mutation.isPending}
        onClick={() =>
          mutation.mutate(insight, {
            onSuccess: setInvestigation,
          })
        }
      >
        {mutation.isPending ? t('investigations.creating') : t('investigations.create')}
      </Button>
      {mutation.isError && <span role="alert">{t('errors.generic')}</span>}
      {investigation && <InvestigationPanel investigation={investigation} />}
    </div>
  )
}

function SavedInvestigations() {
  const { t, locale } = useI18n()
  const query = useInvestigations()
  return (
    <section className="saved-investigations">
      <h2>{t('investigations.saved')}</h2>
      <QueryView query={query}>
        {(data) =>
          data.investigations.length === 0 ? (
            <Card>
              <EmptyState title={t('investigations.empty')} />
            </Card>
          ) : (
            <div className="saved-investigations__list">
              {data.investigations.map((investigation) => (
                <details key={investigation.id} className="saved-investigation">
                  <summary>
                    <span>
                      {t('investigations.savedItem', {
                        metric: investigation.primaryMetricKey
                          ? t(`metric.${investigation.primaryMetricKey}`)
                          : t('investigations.unknownMetric'),
                      })}
                    </span>
                    <time dateTime={investigation.createdAt}>
                      {new Intl.DateTimeFormat(locale, {
                        dateStyle: 'short',
                        timeStyle: 'short',
                      }).format(new Date(investigation.createdAt))}
                    </time>
                  </summary>
                  <InvestigationPanel investigation={investigation} />
                </details>
              ))}
            </div>
          )
        }
      </QueryView>
    </section>
  )
}

export function InsightsPage() {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const query = useInsights()

  return (
    <QueryView query={query}>
      {(d) => {
        const [featured, ...rest] = d.insights
        return (
          <div className="page insights-page">
            <PageHeader title={t('insights.title')}>
              <span className="aera-muted">{t('insights.workspaceHint')}</span>
            </PageHeader>

            <AskAeraPanel />
            <AlertsPanel />

            {!featured && (
              <Card>
                <EmptyState title={t('insights.empty')} />
              </Card>
            )}

            {featured && (
              <article
                className={`insight-workspace insight-workspace--featured insight-workspace--${featured.severity}`}
              >
                <span className="insight-workspace__eyebrow">{t('insights.featured')}</span>
                <InsightItem insight={featured} />
                <AffectedSummary insight={featured} />
                <InsightEvidence insight={featured} currency={workspace.baseCurrency} />
                <InvestigationAction insight={featured} />
              </article>
            )}

            {rest.length > 0 && (
              <section className="insights-feed" aria-label={t('insights.findings')}>
                {rest.map((insight) => (
                  <article
                    className={`insight-workspace insight-workspace--${insight.severity}`}
                    key={insight.id}
                  >
                    <InsightItem insight={insight} />
                    <AffectedSummary insight={insight} />
                    <InsightEvidence insight={insight} currency={workspace.baseCurrency} />
                    <InvestigationAction insight={insight} />
                  </article>
                ))}
              </section>
            )}

            <SavedInvestigations />
          </div>
        )
      }}
    </QueryView>
  )
}
