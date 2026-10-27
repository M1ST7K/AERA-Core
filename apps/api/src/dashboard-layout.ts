import {
  DASHBOARD_LAYOUT_SCHEMA_VERSION,
  OVERVIEW_WIDGET_DEFAULT_CONFIG,
  OVERVIEW_WIDGET_INSTANCE_IDS,
  OVERVIEW_WIDGET_LAYOUT_CONTRACTS,
  OVERVIEW_WIDGET_TYPES,
  PINNABLE_KPI_METRIC_KEYS,
  PINNED_KPI_LIMITS,
  type DashboardLayout,
  type DashboardWidgetLayout,
  type OverviewWidgetType,
} from '@aera/domain'
import { HttpError } from './http'

const widgetTypes = new Set<string>(OVERVIEW_WIDGET_TYPES)
const kpiMetricKeys = new Set<string>(PINNABLE_KPI_METRIC_KEYS)
const MAX_WIDGETS = OVERVIEW_WIDGET_TYPES.length
const MAX_Y = 200

function invalid(field: string, code = 'INVALID'): never {
  throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [field]: code })
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field)
  return value as Record<string, unknown>
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) invalid(field)
  return value as number
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[], field: string) {
  const allowed = new Set(keys)
  for (const key of Object.keys(value)) if (!allowed.has(key)) invalid(field, 'UNSUPPORTED')
}

function validateConfig(
  type: OverviewWidgetType,
  value: unknown,
  field: string,
): Record<string, unknown> {
  const config = record(value, field)
  if (type === 'kpi_strip') {
    onlyKeys(config, ['metricKeys'], field)
    const metricKeys = config['metricKeys']
    if (metricKeys === undefined) return {}
    if (!Array.isArray(metricKeys) || metricKeys.length < 2 || metricKeys.length > 6) invalid(field)
    const normalized = metricKeys.map((key) => {
      if (typeof key !== 'string' || !kpiMetricKeys.has(key)) invalid(field)
      return key
    })
    if (new Set(normalized).size !== normalized.length) invalid(field, 'DUPLICATE')
    return { metricKeys: normalized }
  }

  if (type === 'connection_health' || type === 'recent_activity') {
    onlyKeys(config, ['maxRows'], field)
    const maxRows = config['maxRows']
    if (maxRows === undefined) return {}
    return { maxRows: integer(maxRows, `${field}.maxRows`, 3, 8) }
  }

  onlyKeys(config, [], field)
  return {}
}

function overlaps(a: DashboardWidgetLayout, b: DashboardWidgetLayout): boolean {
  if (!a.visible || !b.visible) return false
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

export function parseOverviewDashboardLayout(value: unknown): Omit<DashboardLayout, 'updatedAt'> {
  const body = record(value, 'layout')
  onlyKeys(body, ['dashboardId', 'schemaVersion', 'widgets'], 'layout')

  if (body['dashboardId'] !== 'overview') invalid('dashboardId')
  if (body['schemaVersion'] !== DASHBOARD_LAYOUT_SCHEMA_VERSION) {
    invalid('schemaVersion', 'UNSUPPORTED')
  }

  const rawWidgets = body['widgets']
  if (!Array.isArray(rawWidgets) || rawWidgets.length > MAX_WIDGETS) invalid('widgets')

  const seenIds = new Set<string>()
  const seenTypes = new Set<string>()
  const widgets = rawWidgets.map((raw, index): DashboardWidgetLayout => {
    const field = `widgets.${index}`
    const widget = record(raw, field)
    onlyKeys(
      widget,
      ['id', 'type', 'x', 'y', 'w', 'h', 'visible', 'config', 'widgetVersion'],
      field,
    )

    const typeValue = widget['type']
    if (typeof typeValue !== 'string' || !widgetTypes.has(typeValue)) invalid(`${field}.type`)
    const type = typeValue as OverviewWidgetType
    const contract = OVERVIEW_WIDGET_LAYOUT_CONTRACTS[type]

    const id = widget['id']
    if (typeof id !== 'string' || id !== OVERVIEW_WIDGET_INSTANCE_IDS[type]) {
      invalid(`${field}.id`)
    }
    if (seenIds.has(id) || seenTypes.has(type)) invalid(field, 'DUPLICATE')
    seenIds.add(id)
    seenTypes.add(type)

    const x = integer(widget['x'], `${field}.x`, 0, 11)
    const y = integer(widget['y'], `${field}.y`, 0, MAX_Y)
    const w = integer(widget['w'], `${field}.w`, contract.minW, contract.maxW)
    const h = integer(widget['h'], `${field}.h`, contract.minH, contract.maxH)
    if (x + w > 12) invalid(`${field}.w`, 'OUT_OF_GRID')
    if (typeof widget['visible'] !== 'boolean') invalid(`${field}.visible`)
    if (!contract.hideable && widget['visible'] !== true) invalid(`${field}.visible`, 'REQUIRED')
    if (widget['widgetVersion'] !== contract.version)
      invalid(`${field}.widgetVersion`, 'UNSUPPORTED')

    return {
      id,
      type,
      x,
      y,
      w,
      h,
      visible: widget['visible'],
      config: validateConfig(type, widget['config'], `${field}.config`),
      widgetVersion: contract.version,
    }
  })

  if (!seenTypes.has('kpi_strip')) invalid('widgets', 'MISSING_REQUIRED')

  for (let i = 0; i < widgets.length; i += 1) {
    for (let j = i + 1; j < widgets.length; j += 1) {
      if (overlaps(widgets[i]!, widgets[j]!)) invalid('widgets', 'OVERLAP')
    }
  }

  return {
    dashboardId: 'overview',
    schemaVersion: DASHBOARD_LAYOUT_SCHEMA_VERSION,
    widgets,
  }
}

export function defaultOverviewDashboardLayout(): Omit<DashboardLayout, 'updatedAt'> {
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
        config: { ...OVERVIEW_WIDGET_DEFAULT_CONFIG[type] },
        widgetVersion: contract.version,
      }
    }),
  }
}

/** Accepts exactly the 3–4 unique pinnable keys a user may choose for the KPI strip. */
export function parsePinnedKpiKeys(value: unknown): string[] {
  const body = record(value, 'body')
  onlyKeys(body, ['metricKeys'], 'body')
  const keys = body['metricKeys']
  if (
    !Array.isArray(keys) ||
    keys.length < PINNED_KPI_LIMITS.min ||
    keys.length > PINNED_KPI_LIMITS.max
  ) {
    invalid('metricKeys', 'COUNT')
  }
  const normalized = keys.map((key) => {
    if (typeof key !== 'string' || !kpiMetricKeys.has(key)) invalid('metricKeys', 'UNSUPPORTED')
    return key
  })
  if (new Set(normalized).size !== normalized.length) invalid('metricKeys', 'DUPLICATE')
  return normalized
}

/**
 * The user's layout with the KPI strip choice replaced; `null` resets the strip to automatic.
 * Every other widget keeps the user's placement. A user without a layout gets the default one.
 */
export function withPinnedKpis(
  layout: DashboardLayout | undefined,
  metricKeys: string[] | null,
): Omit<DashboardLayout, 'updatedAt'> {
  const base = layout ?? defaultOverviewDashboardLayout()
  return parseOverviewDashboardLayout({
    dashboardId: base.dashboardId,
    schemaVersion: base.schemaVersion,
    widgets: base.widgets.map((widget) =>
      widget.type === 'kpi_strip'
        ? { ...widget, config: metricKeys === null ? {} : { metricKeys } }
        : widget,
    ),
  })
}
