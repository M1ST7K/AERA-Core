import type {
  DashboardDto,
  DashboardWidgetLayoutDto,
  RevenueDto,
  UpdateDashboardLayoutDto,
} from '@aera/contracts'
import { useI18n } from '@aera/ui'
import { OVERVIEW_WIDGET_REGISTRY } from './registry'
import { OverviewWidgetContent, WidgetErrorBoundary } from './widgets'

function byType(
  layout: UpdateDashboardLayoutDto,
  type: DashboardWidgetLayoutDto['type'],
): DashboardWidgetLayoutDto | null {
  const widget = layout.widgets.find((item) => item.type === type)
  return widget?.visible ? widget : null
}

function Render({
  dashboard,
  revenue,
  widget,
}: {
  dashboard: DashboardDto
  revenue: RevenueDto | undefined
  widget: DashboardWidgetLayoutDto
}) {
  const { t } = useI18n()
  const definition = OVERVIEW_WIDGET_REGISTRY[widget.type]
  return (
    <WidgetErrorBoundary
      errorTitle={t('overview.edit.widgetError', { widget: t(definition.titleKey) })}
      retryLabel={t('overview.edit.retry')}
    >
      <OverviewWidgetContent
        dashboard={dashboard}
        revenue={revenue}
        widget={widget}
        presentation="regular"
      />
    </WidgetErrorBoundary>
  )
}

export function DefaultOverviewComposition({
  dashboard,
  revenue,
  layout,
}: {
  dashboard: DashboardDto
  revenue: RevenueDto | undefined
  layout: UpdateDashboardLayoutDto
}) {
  const kpi = byType(layout, 'kpi_strip')
  const pulse = byType(layout, 'business_pulse')
  const actions = byType(layout, 'action_required')
  const intelligence = byType(layout, 'aera_intelligence')
  const health = byType(layout, 'connection_health')
  const activity = byType(layout, 'recent_activity')
  const performance = byType(layout, 'performance')
  const quality = byType(layout, 'data_quality')

  return (
    <>
      {kpi && <Render dashboard={dashboard} revenue={revenue} widget={kpi} />}

      {(pulse || actions) && (
        <div className="overview-primary-grid">
          {pulse && <Render dashboard={dashboard} revenue={revenue} widget={pulse} />}
          {actions && <Render dashboard={dashboard} revenue={revenue} widget={actions} />}
        </div>
      )}

      {(intelligence || health) && (
        <div className="overview-secondary-grid">
          {intelligence && <Render dashboard={dashboard} revenue={revenue} widget={intelligence} />}
          {health && <Render dashboard={dashboard} revenue={revenue} widget={health} />}
        </div>
      )}

      {(activity || performance || quality) && (
        <div className="overview-bottom-grid">
          {activity && <Render dashboard={dashboard} revenue={revenue} widget={activity} />}
          {performance && <Render dashboard={dashboard} revenue={revenue} widget={performance} />}
          {quality && <Render dashboard={dashboard} revenue={revenue} widget={quality} />}
        </div>
      )}
    </>
  )
}
