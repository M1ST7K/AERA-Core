import {
  OVERVIEW_WIDGET_DEFAULT_CONFIG,
  OVERVIEW_WIDGET_INSTANCE_IDS,
  OVERVIEW_WIDGET_LAYOUT_CONTRACTS,
  OVERVIEW_WIDGET_TYPES,
  type OverviewWidgetType,
} from '@aera/domain'

export type OverviewWidgetCategory =
  'business' | 'sales' | 'operations' | 'data' | 'ai' | 'activity'

export type OverviewWidgetDefinition = {
  type: OverviewWidgetType
  id: string
  titleKey: string
  descriptionKey: string
  category: OverviewWidgetCategory
  defaultConfig: Record<string, unknown>
  requiredPermissions: readonly string[]
  availability: 'always'
  configurable: boolean
  hideable: boolean
  resizable: boolean
  singleInstance: true
  version: number
  defaultW: number
  defaultH: number
  minW: number
  minH: number
  maxW: number
  maxH: number
}

const meta: Record<
  OverviewWidgetType,
  Pick<OverviewWidgetDefinition, 'titleKey' | 'descriptionKey' | 'category'>
> = {
  kpi_strip: {
    titleKey: 'overview.widgets.kpi.title',
    descriptionKey: 'overview.widgets.kpi.description',
    category: 'business',
  },
  business_pulse: {
    titleKey: 'overview.widgets.pulse.title',
    descriptionKey: 'overview.widgets.pulse.description',
    category: 'business',
  },
  action_required: {
    titleKey: 'overview.widgets.actions.title',
    descriptionKey: 'overview.widgets.actions.description',
    category: 'operations',
  },
  aera_intelligence: {
    titleKey: 'overview.widgets.intelligence.title',
    descriptionKey: 'overview.widgets.intelligence.description',
    category: 'ai',
  },
  connection_health: {
    titleKey: 'overview.widgets.health.title',
    descriptionKey: 'overview.widgets.health.description',
    category: 'operations',
  },
  recent_activity: {
    titleKey: 'overview.widgets.activity.title',
    descriptionKey: 'overview.widgets.activity.description',
    category: 'activity',
  },
  performance: {
    titleKey: 'overview.widgets.performance.title',
    descriptionKey: 'overview.widgets.performance.description',
    category: 'sales',
  },
  data_quality: {
    titleKey: 'overview.widgets.quality.title',
    descriptionKey: 'overview.widgets.quality.description',
    category: 'data',
  },
}

export const OVERVIEW_WIDGET_REGISTRY: Record<OverviewWidgetType, OverviewWidgetDefinition> =
  Object.fromEntries(
    OVERVIEW_WIDGET_TYPES.map((type) => {
      const contract = OVERVIEW_WIDGET_LAYOUT_CONTRACTS[type]
      return [
        type,
        {
          type,
          id: OVERVIEW_WIDGET_INSTANCE_IDS[type],
          ...meta[type],
          defaultConfig: structuredClone(OVERVIEW_WIDGET_DEFAULT_CONFIG[type]),
          requiredPermissions: [],
          availability: 'always' as const,
          configurable: contract.configurable,
          hideable: contract.hideable,
          resizable: contract.resizable,
          singleInstance: true as const,
          version: contract.version,
          defaultW: contract.defaultW,
          defaultH: contract.defaultH,
          minW: contract.minW,
          minH: contract.minH,
          maxW: contract.maxW,
          maxH: contract.maxH,
        },
      ]
    }),
  ) as unknown as Record<OverviewWidgetType, OverviewWidgetDefinition>

export const OVERVIEW_WIDGET_DEFINITIONS = OVERVIEW_WIDGET_TYPES.map(
  (type) => OVERVIEW_WIDGET_REGISTRY[type],
)
