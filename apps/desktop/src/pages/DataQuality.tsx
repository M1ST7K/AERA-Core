import { Card, EmptyState, SeverityBadge, formatRatio, useI18n } from '@aera/ui'
import { useDataQuality } from '../queries'
import { PageHeader, QueryView } from './common'

export function DataQualityPage() {
  const { t, locale } = useI18n()
  const query = useDataQuality()
  return (
    <QueryView query={query}>
      {(d) => (
        <div className="page">
          <PageHeader title={t('dq.title')} />
          <Card>
            <div className="coverage">
              <span>{t('dq.coverage')}</span>
              <strong>{formatRatio(d.attributionCoverage.value, locale, 0)}</strong>
              <span className={`coverage__level coverage__level--${d.attributionCoverage.level}`}>
                {t(`dq.coverage.${d.attributionCoverage.level}`)}
              </span>
            </div>
          </Card>
          {d.issues.length === 0 ? (
            <Card>
              <EmptyState title={t('dq.empty')} />
            </Card>
          ) : (
            <Card>
              <div className="issue-list">
                {d.issues.map((issue) => (
                  <div className="issue" key={issue.id} data-testid={`issue-${issue.code}`}>
                    <div className="issue__head">
                      <SeverityBadge severity={issue.severity} />
                      <span className="aera-muted">{t(`dq.section.${issue.section}`)}</span>
                    </div>
                    <div className="issue__title">{t(issue.messageKey, issue.messageParams)}</div>
                    <div className="issue__action">
                      <span className="aera-muted">{t('dq.recommended')}:</span>{' '}
                      {t(issue.recommendedActionKey)}
                    </div>
                    {issue.affectedMetrics.length > 0 && (
                      <div className="aera-muted issue__meta">
                        {t('dq.affects', {
                          metrics: issue.affectedMetrics.map((m) => t(`metric.${m}`)).join(', '),
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </Card>
          )}
        </div>
      )}
    </QueryView>
  )
}
