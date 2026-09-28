import {
  DASHBOARD_LAYOUT_SCHEMA_VERSION,
  OVERVIEW_KPI_METRIC_KEYS,
  OVERVIEW_WIDGET_INSTANCE_IDS,
  OVERVIEW_WIDGET_LAYOUT_CONTRACTS,
  OVERVIEW_WIDGET_TYPES,
  defineCapabilities,
  type Connection,
  type DashboardWidgetLayout,
  type OverviewWidgetType,
} from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { generateOverviewDashboardLayout, parseOverviewDashboardLayout } from './dashboard-layout'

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

function connection(capabilities: Connection['capabilities']): Connection {
  return {
    id: 'conn_generated',
    workspaceId: 'ws',
    kind: 'business',
    position: 1,
    providerKey: 'test',
    providerVersion: '1',
    displayName: 'Test source',
    accountDescriptor: 'Account',
    category: 'crm',
    capabilities,
    health: { status: 'healthy', errorCount: 0 },
    createdAt: '2026-09-28T00:00:00.000Z',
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

describe('source-generated overview layout', () => {
  it('generates revenue and funnel widgets from a revenue-capable business source', () => {
    const layout = generateOverviewDashboardLayout([
      connection(
        defineCapabilities({
          customers: true,
          leads: true,
          orders: true,
          outcomes: true,
          payments: true,
          expectedValue: true,
          verifiedRevenue: true,
        }),
      ),
    ])
    expect(layout).not.toBeNull()
    expect(layout?.widgets.find((item) => item.type === 'business_pulse')?.visible).toBe(true)
    expect(layout?.widgets.find((item) => item.type === 'performance')?.visible).toBe(true)
    expect(layout?.widgets.find((item) => item.type === 'kpi_strip')?.config['metricKeys']).toEqual(
      [
        'verified_paid_revenue',
        'completed_outcomes',
        'lead_to_completed_rate',
        'avg_verified_revenue_per_completed',
      ],
    )
    expect(() => parseOverviewDashboardLayout(layout)).not.toThrow()
  })

  it('hides unsupported revenue/funnel widgets and keeps customer KPI for a customer-only source', () => {
    const layout = generateOverviewDashboardLayout([
      connection(defineCapabilities({ customers: true, polling: true })),
    ])
    expect(layout).not.toBeNull()
    expect(layout?.widgets.find((item) => item.type === 'business_pulse')?.visible).toBe(false)
    expect(layout?.widgets.find((item) => item.type === 'performance')?.visible).toBe(false)
    expect(layout?.widgets.find((item) => item.type === 'kpi_strip')?.config).toEqual({})
  })

  it('does not generate a business dashboard from auxiliary-only sources', () => {
    const auxiliary = {
      ...connection(defineCapabilities({ webSessions: true })),
      kind: 'auxiliary' as const,
    }
    expect(generateOverviewDashboardLayout([auxiliary])).toBeNull()
  })
})
