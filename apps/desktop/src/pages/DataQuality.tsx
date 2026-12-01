import { Card, EmptyState, SeverityBadge, formatAgo, formatRatio, useI18n } from '@aera/ui'
import { Link } from '@tanstack/react-router'
import { useConnections, useDataQuality } from '../queries'
import { PageHeader, QueryView } from './common'

export function DataQualityPage() {
  const { t, locale } = useI18n()
  const query = useDataQuality()
  const connections = useConnections()
  // Any active business source, payment-only included: slot usage is not the same question.
  const noBusinessSource =
    connections.data !== undefined &&
    !connections.data.connections.some((connection) => connection.kind === 'business')

  return (
    <QueryView query={query}>
      {(d) => {
        const now = new Date()
        const critical = d.bySeverity.critical + d.bySeverity.high
        const warnings = d.bySeverity.medium + d.bySeverity.low
        const informational = d.bySeverity.info
        return (
          <div className="page data-quality-page">
            <PageHeader title={t('dq.title')} />

            <section className="dq-summary-strip" aria-label={t('dq.healthSummary')}>
              <div>
                <span>{t('dq.openIssues')}</span>
                <strong>{d.issues.length}</strong>
              </div>
              <div>
                <span>{t('dq.criticalIssues')}</span>
                <strong className={critical > 0 ? 'is-danger' : undefined}>{critical}</strong>
              </div>
              <div>
                <span>{t('dq.warningIssues')}</span>
                <strong className={warnings > 0 ? 'is-warning' : undefined}>{warnings}</strong>
              </div>
              <div>
                <span>{t('dq.infoIssues')}</span>
                <strong>{informational}</strong>
              </div>
              <div>
                <span>{t('dq.coverage')}</span>
                <strong>{formatRatio(d.attributionCoverage.value, locale, 0)}</strong>
                <small
                  className={`coverage__level coverage__level--${d.attributionCoverage.level}`}
                >
                  {t(`dq.coverage.${d.attributionCoverage.level}`)}
                </small>
              </div>
            </section>

            {d.issues.length === 0 ? (
              <Card>
                <EmptyState
                  title={t(noBusinessSource ? 'dq.noSources' : 'dq.empty')}
                  {...(noBusinessSource ? { body: t('dq.noSourcesBody') } : {})}
                />
              </Card>
            ) : (
              <Card className="dq-issues-card">
                <div className="issue-list">
                  {d.issues.map((issue) => (
                    <article
                      className="issue dq-issue"
                      key={issue.id}
                      data-testid={`issue-${issue.code}`}
                    >
                      <div className="issue__head">
                        <div className="dq-issue__badges">
                          <SeverityBadge severity={issue.severity} />
                          <span className="dq-category">{t(`dq.section.${issue.section}`)}</span>
                        </div>
                        <time className="dq-issue__time">
                          {formatAgo(issue.lastSeenAt, now, t) ??
                            new Date(issue.lastSeenAt).toLocaleString('ru-RU')}
                        </time>
                      </div>
                      <div className="issue__title">{t(issue.messageKey, issue.messageParams)}</div>
                      <div className="issue__action">
                        <span className="aera-muted">{t('dq.recommended')}:</span>{' '}
                        {t(issue.recommendedActionKey)}
                      </div>
                      <div className="dq-issue__footer">
                        <div className="aera-muted issue__meta">
                          {issue.affectedMetrics.length > 0
                            ? t('dq.affects', {
                                metrics: issue.affectedMetrics
                                  .map((metric) => t(`metric.${metric}`))
                                  .join(', '),
                              })
                            : t('dq.noMetricImpact')}
                          {issue.occurrences > 1 &&
                            ` · ${t('dq.occurrences', { count: issue.occurrences })}`}
                        </div>
                        {issue.connectionId && (
                          <Link
                            to="/integrations/$connectionId"
                            params={{ connectionId: issue.connectionId }}
                            className="insight__link"
                          >
                            {t('dq.openConnection')} →
                          </Link>
                        )}
                      </div>
                    </article>
                  ))}
                </div>
              </Card>
            )}
          </div>
        )
      }}
    </QueryView>
  )
}
