export const DASHBOARD_LAYOUT_SCHEMA_VERSION = 1 as const

export const DASHBOARD_IDS = ['overview'] as const
export type DashboardId = (typeof DASHBOARD_IDS)[number]

export const OVERVIEW_WIDGET_TYPES = [
  'kpi_strip',
  'business_pulse',
  'action_required',
  'aera_intelligence',
  'connection_health',
  'recent_activity',
  'performance',
  'data_quality',
] as const

export type OverviewWidgetType = (typeof OVERVIEW_WIDGET_TYPES)[number]

export const OVERVIEW_WIDGET_INSTANCE_IDS = {
  kpi_strip: 'overview.kpi-strip',
  business_pulse: 'overview.business-pulse',
  action_required: 'overview.action-required',
  aera_intelligence: 'overview.aera-intelligence',
  connection_health: 'overview.connection-health',
  recent_activity: 'overview.recent-activity',
  performance: 'overview.performance',
  data_quality: 'overview.data-quality',
} as const satisfies Record<OverviewWidgetType, string>

export type DashboardWidgetLayout = {
  id: string
  type: OverviewWidgetType
  x: number
  y: number
  w: number
  h: number
  visible: boolean
  config: Record<string, unknown>
  widgetVersion: number
}

export type DashboardLayout = {
  dashboardId: DashboardId
  schemaVersion: number
  widgets: DashboardWidgetLayout[]
  updatedAt: string | null
}

export type OverviewWidgetLayoutContract = {
  defaultX: number
  defaultY: number
  defaultW: number
  defaultH: number
  minW: number
  minH: number
  maxW: number
  maxH: number
  resizable: boolean
  hideable: boolean
  configurable: boolean
  singleInstance: boolean
  version: number
}

export const OVERVIEW_WIDGET_LAYOUT_CONTRACTS = {
  kpi_strip: {
    defaultX: 0,
    defaultY: 0,
    defaultW: 12,
    defaultH: 3,
    minW: 6,
    minH: 3,
    maxW: 12,
    maxH: 4,
    resizable: true,
    hideable: false,
    configurable: true,
    singleInstance: true,
    version: 1,
  },
  business_pulse: {
    defaultX: 0,
    defaultY: 3,
    defaultW: 8,
    defaultH: 7,
    minW: 6,
    minH: 6,
    maxW: 12,
    maxH: 10,
    resizable: true,
    hideable: true,
    configurable: false,
    singleInstance: true,
    version: 1,
  },
  action_required: {
    defaultX: 8,
    defaultY: 3,
    defaultW: 4,
    defaultH: 7,
    minW: 4,
    minH: 5,
    maxW: 6,
    maxH: 9,
    resizable: true,
    hideable: true,
    configurable: false,
    singleInstance: true,
    version: 1,
  },
  aera_intelligence: {
    defaultX: 0,
    defaultY: 10,
    defaultW: 8,
    defaultH: 4,
    minW: 6,
    minH: 4,
    maxW: 12,
    maxH: 6,
    resizable: true,
    hideable: true,
    configurable: false,
    singleInstance: true,
    version: 1,
  },
  connection_health: {
    defaultX: 8,
    defaultY: 10,
    defaultW: 4,
    defaultH: 4,
    minW: 4,
    minH: 4,
    maxW: 6,
    maxH: 7,
    resizable: true,
    hideable: true,
    configurable: true,
    singleInstance: true,
    version: 1,
  },
  recent_activity: {
    defaultX: 0,
    defaultY: 14,
    defaultW: 5,
    defaultH: 4,
    minW: 4,
    minH: 4,
    maxW: 8,
    maxH: 7,
    resizable: true,
    hideable: true,
    configurable: true,
    singleInstance: true,
    version: 1,
  },
  performance: {
    defaultX: 5,
    defaultY: 14,
    defaultW: 4,
    defaultH: 4,
    minW: 3,
    minH: 4,
    maxW: 6,
    maxH: 6,
    resizable: true,
    hideable: true,
    configurable: false,
    singleInstance: true,
    version: 1,
  },
  data_quality: {
    defaultX: 9,
    defaultY: 14,
    defaultW: 3,
    defaultH: 4,
    minW: 3,
    minH: 4,
    maxW: 6,
    maxH: 6,
    resizable: true,
    hideable: true,
    configurable: false,
    singleInstance: true,
    version: 1,
  },
} as const satisfies Record<OverviewWidgetType, OverviewWidgetLayoutContract>

export const OVERVIEW_KPI_METRIC_KEYS = [
  'verified_paid_revenue',
  'expected_revenue',
  'completed_outcomes',
  'new_intents',
  'lead_to_completed_rate',
  'cancellation_rate',
  'revenue_attribution_coverage',
  'customers',
  'avg_verified_revenue_per_completed',
  'repeat_customer_rate',
] as const

export const OVERVIEW_WIDGET_DEFAULT_CONFIG: Record<OverviewWidgetType, Record<string, unknown>> = {
  kpi_strip: { metricKeys: OVERVIEW_KPI_METRIC_KEYS.slice(0, 4) },
  business_pulse: {},
  action_required: {},
  aera_intelligence: {},
  connection_health: { maxRows: 5 },
  recent_activity: { maxRows: 5 },
  performance: {},
  data_quality: {},
}

export function createDefaultOverviewDashboardLayout(): Omit<DashboardLayout, 'updatedAt'> {
  return {
    dashboardId: 'overview',
    schemaVersion: DASHBOARD_LAYOUT_SCHEMA_VERSION,
    widgets: OVERVIEW_WIDGET_TYPES.map((type) => {
      const contract = OVERVIEW_WIDGET_LAYOUT_CONTRACTS[type]
      return {
        id: OVERVIEW_WIDGET_INSTANCE_IDS[type],
        type,
        x: contract.defaultX,
        y: contract.defaultY,
        w: contract.defaultW,
        h: contract.defaultH,
        visible: true,
        config: Object.fromEntries(
          Object.entries(OVERVIEW_WIDGET_DEFAULT_CONFIG[type]).map(([key, value]) => [
            key,
            Array.isArray(value) ? [...value] : value,
          ]),
        ),
        widgetVersion: contract.version,
      }
    }),
  }
}
