import {
  DASHBOARD_LAYOUT_SCHEMA_VERSION,
  OVERVIEW_KPI_METRIC_KEYS,
  OVERVIEW_WIDGET_INSTANCE_IDS,
  OVERVIEW_WIDGET_LAYOUT_CONTRACTS,
  OVERVIEW_WIDGET_TYPES,
  type DashboardWidgetLayout,
  type OverviewWidgetType,
} from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { parseOverviewDashboardLayout } from './dashboard-layout'

function widget(type: OverviewWidgetType): DashboardWidgetLayout {
  const contract = OVERVIEW_WIDGET_LAYOUT_CONTRACTS[type]
  return {
    id: OVERVIEW_WIDGET_INSTANCE_IDS[type],
    type,
    x: contract.defaultX,
    y: contract.defaultY,
    w: contract.defaultW,
    h: contract.defaultH,
    visible: true,
    config:
      type === 'kpi_strip'
        ? { metricKeys: OVERVIEW_KPI_METRIC_KEYS.slice(0, 4) }
        : type === 'connection_health' || type === 'recent_activity'
          ? { maxRows: 5 }
          : {},
    widgetVersion: contract.version,
  }
}

function canonical() {
  return {
    dashboardId: 'overview' as const,
    schemaVersion: DASHBOARD_LAYOUT_SCHEMA_VERSION,
    widgets: OVERVIEW_WIDGET_TYPES.map(widget),
  }
}

describe('dashboard layout API validation', () => {
  it('accepts the canonical overview layout', () => {
    expect(parseOverviewDashboardLayout(canonical())).toEqual(canonical())
  })

  it('rejects overlapping visible widgets', () => {
    const layout = canonical()
    const pulse = layout.widgets.find((item) => item.type === 'business_pulse')!
    const action = layout.widgets.find((item) => item.type === 'action_required')!
    action.x = pulse.x
    action.y = pulse.y
    expect(() => parseOverviewDashboardLayout(layout)).toThrowError()
  })

  it('rejects unknown widget ids and config keys', () => {
    const badId = canonical()
    badId.widgets[0]!.id = 'random'
    expect(() => parseOverviewDashboardLayout(badId)).toThrowError()

    const badConfig = canonical()
    badConfig.widgets.find((item) => item.type === 'business_pulse')!.config = {
      color: 'red',
    }
    expect(() => parseOverviewDashboardLayout(badConfig)).toThrowError()
  })

  it('rejects hiding the required KPI widget', () => {
    const layout = canonical()
    layout.widgets.find((item) => item.type === 'kpi_strip')!.visible = false
    expect(() => parseOverviewDashboardLayout(layout)).toThrowError()
  })

  it('rejects unsupported schema versions and out-of-grid coordinates', () => {
    const schema = canonical()
    ;(schema as { schemaVersion: number }).schemaVersion = 2
    expect(() => parseOverviewDashboardLayout(schema)).toThrowError()

    const grid = canonical()
    grid.widgets.find((item) => item.type === 'action_required')!.x = 11
    expect(() => parseOverviewDashboardLayout(grid)).toThrowError()
  })
})
