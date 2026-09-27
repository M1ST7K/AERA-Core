import type { DashboardLayoutDto, UpdateDashboardLayoutDto } from '@aera/contracts'
import {
  DASHBOARD_LAYOUT_SCHEMA_VERSION,
  OVERVIEW_KPI_METRIC_KEYS,
  OVERVIEW_WIDGET_DEFAULT_CONFIG,
  OVERVIEW_WIDGET_INSTANCE_IDS,
  OVERVIEW_WIDGET_LAYOUT_CONTRACTS,
  OVERVIEW_WIDGET_TYPES,
  type DashboardWidgetLayout,
  type OverviewWidgetType,
} from '@aera/domain'
import type { Layout } from 'react-grid-layout/legacy'

function defaultWidget(type: OverviewWidgetType): DashboardWidgetLayout {
  const contract = OVERVIEW_WIDGET_LAYOUT_CONTRACTS[type]
  return {
    id: OVERVIEW_WIDGET_INSTANCE_IDS[type],
    type,
    x: contract.defaultX,
    y: contract.defaultY,
    w: contract.defaultW,
    h: contract.defaultH,
    visible: true,
    config: structuredClone(OVERVIEW_WIDGET_DEFAULT_CONFIG[type]),
    widgetVersion: contract.version,
  }
}

export function createDefaultOverviewLayout(): UpdateDashboardLayoutDto {
  return {
    dashboardId: 'overview',
    schemaVersion: DASHBOARD_LAYOUT_SCHEMA_VERSION,
    widgets: OVERVIEW_WIDGET_TYPES.map(defaultWidget),
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function isFiniteInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Number.isFinite(value)
}

function sanitizeConfig(
  type: OverviewWidgetType,
  config: Record<string, unknown>,
): Record<string, unknown> {
  if (type === 'kpi_strip') {
    const requested = Array.isArray(config['metricKeys'])
      ? config['metricKeys'].filter(
          (key): key is (typeof OVERVIEW_KPI_METRIC_KEYS)[number] =>
            typeof key === 'string' &&
            (OVERVIEW_KPI_METRIC_KEYS as readonly string[]).includes(key),
        )
      : []
    const unique = [...new Set(requested)].slice(0, 6)
    return {
      metricKeys:
        unique.length >= 2
          ? unique
          : [...(OVERVIEW_WIDGET_DEFAULT_CONFIG.kpi_strip['metricKeys'] as string[])],
    }
  }
  if (type === 'connection_health' || type === 'recent_activity') {
    const maxRows = config['maxRows']
    return {
      maxRows:
        isFiniteInteger(maxRows) && maxRows >= 3 && maxRows <= 8
          ? maxRows
          : OVERVIEW_WIDGET_DEFAULT_CONFIG[type]['maxRows'],
    }
  }
  return {}
}

function collide(a: DashboardWidgetLayout, b: DashboardWidgetLayout): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

function firstFreePosition(
  placed: readonly DashboardWidgetLayout[],
  width: number,
  height: number,
): { x: number; y: number } {
  const visible = placed.filter((item) => item.visible)
  const maxY = visible.reduce((max, item) => Math.max(max, item.y + item.h), 0)
  for (let y = 0; y <= maxY + 1; y += 1) {
    for (let x = 0; x <= 12 - width; x += 1) {
      const candidate: DashboardWidgetLayout = {
        id: '__candidate__',
        type: 'business_pulse',
        x,
        y,
        w: width,
        h: height,
        visible: true,
        config: {},
        widgetVersion: 1,
      }
      if (!visible.some((item) => collide(candidate, item))) return { x, y }
    }
  }
  return { x: 0, y: maxY }
}

function normalizeWidget(
  raw: DashboardWidgetLayout,
  placed: readonly DashboardWidgetLayout[],
): DashboardWidgetLayout | null {
  if (!(OVERVIEW_WIDGET_TYPES as readonly string[]).includes(raw.type)) return null
  const type = raw.type
  const contract = OVERVIEW_WIDGET_LAYOUT_CONTRACTS[type]
  if (raw.id !== OVERVIEW_WIDGET_INSTANCE_IDS[type]) return null

  const w = clamp(isFiniteInteger(raw.w) ? raw.w : contract.defaultW, contract.minW, contract.maxW)
  const h = clamp(isFiniteInteger(raw.h) ? raw.h : contract.defaultH, contract.minH, contract.maxH)
  let x = clamp(isFiniteInteger(raw.x) ? raw.x : contract.defaultX, 0, 12 - w)
  let y = clamp(isFiniteInteger(raw.y) ? raw.y : contract.defaultY, 0, 200)
  const visible = contract.hideable ? raw.visible !== false : true
  const candidate: DashboardWidgetLayout = {
    id: raw.id,
    type,
    x,
    y,
    w,
    h,
    visible,
    config: sanitizeConfig(type, raw.config ?? {}),
    widgetVersion: contract.version,
  }

  if (visible && placed.some((item) => item.visible && collide(candidate, item))) {
    const position = firstFreePosition(placed, w, h)
    x = position.x
    y = position.y
  }

  return { ...candidate, x, y }
}

export function reconcileOverviewLayout(
  stored: DashboardLayoutDto | null | undefined,
): UpdateDashboardLayoutDto {
  if (!stored || stored.dashboardId !== 'overview') return createDefaultOverviewLayout()
  if (stored.schemaVersion !== DASHBOARD_LAYOUT_SCHEMA_VERSION) return createDefaultOverviewLayout()

  const placed: DashboardWidgetLayout[] = []
  const byType = new Map(stored.widgets.map((widget) => [widget.type, widget]))

  for (const type of OVERVIEW_WIDGET_TYPES) {
    const raw = byType.get(type)
    if (!raw) {
      const fallback = defaultWidget(type)
      const position = firstFreePosition(placed, fallback.w, fallback.h)
      placed.push({ ...fallback, ...position })
      continue
    }
    const normalized = normalizeWidget(raw, placed)
    if (normalized) placed.push(normalized)
  }

  return {
    dashboardId: 'overview',
    schemaVersion: DASHBOARD_LAYOUT_SCHEMA_VERSION,
    widgets: placed,
  }
}

export function isDefaultOverviewLayout(layout: UpdateDashboardLayoutDto): boolean {
  const defaults = createDefaultOverviewLayout()
  return JSON.stringify(layout.widgets) === JSON.stringify(defaults.widgets)
}

export function cloneOverviewLayout(layout: UpdateDashboardLayoutDto): UpdateDashboardLayoutDto {
  return structuredClone(layout)
}

export function toGridLayout(layout: UpdateDashboardLayoutDto): Layout {
  return layout.widgets
    .filter((widget) => widget.visible)
    .map((widget) => {
      const contract = OVERVIEW_WIDGET_LAYOUT_CONTRACTS[widget.type]
      return {
        i: widget.id,
        x: widget.x,
        y: widget.y,
        w: widget.w,
        h: widget.h,
        minW: contract.minW,
        minH: contract.minH,
        maxW: contract.maxW,
        maxH: contract.maxH,
        isResizable: contract.resizable,
      }
    })
}

export function applyGridLayout(
  current: UpdateDashboardLayoutDto,
  grid: Layout,
): UpdateDashboardLayoutDto {
  const positions = new Map(grid.map((item) => [item.i, item]))
  return {
    ...current,
    widgets: current.widgets.map((widget) => {
      const item = positions.get(widget.id)
      if (!item || !widget.visible) return widget
      return {
        ...widget,
        x: item.x,
        y: item.y,
        w: item.w,
        h: item.h,
      }
    }),
  }
}

export function hideWidget(
  current: UpdateDashboardLayoutDto,
  type: OverviewWidgetType,
): UpdateDashboardLayoutDto {
  const contract = OVERVIEW_WIDGET_LAYOUT_CONTRACTS[type]
  if (!contract.hideable) return current
  return {
    ...current,
    widgets: current.widgets.map((widget) =>
      widget.type === type ? { ...widget, visible: false } : widget,
    ),
  }
}

export function showWidget(
  current: UpdateDashboardLayoutDto,
  type: OverviewWidgetType,
): UpdateDashboardLayoutDto {
  const widgets = current.widgets.map((widget) => ({ ...widget }))
  const target = widgets.find((widget) => widget.type === type)
  if (!target) return current
  const position = firstFreePosition(
    widgets.filter((widget) => widget.type !== type),
    target.w,
    target.h,
  )
  target.visible = true
  target.x = position.x
  target.y = position.y
  return { ...current, widgets }
}

export function nudgeWidget(
  current: UpdateDashboardLayoutDto,
  type: OverviewWidgetType,
  dx: number,
  dy: number,
): UpdateDashboardLayoutDto {
  const target = current.widgets.find((widget) => widget.type === type)
  if (!target || !target.visible) return current
  const candidate = {
    ...target,
    x: clamp(target.x + dx, 0, 12 - target.w),
    y: clamp(target.y + dy, 0, 200),
  }
  if (
    current.widgets.some(
      (widget) => widget.type !== type && widget.visible && collide(candidate, widget),
    )
  ) {
    return current
  }
  return {
    ...current,
    widgets: current.widgets.map((widget) => (widget.type === type ? candidate : widget)),
  }
}

export function updateWidgetConfig(
  current: UpdateDashboardLayoutDto,
  type: OverviewWidgetType,
  config: Record<string, unknown>,
): UpdateDashboardLayoutDto {
  return {
    ...current,
    widgets: current.widgets.map((widget) =>
      widget.type === type ? { ...widget, config: sanitizeConfig(type, config) } : widget,
    ),
  }
}

export function widgetPresentation(
  widget: DashboardWidgetLayout,
): 'compact' | 'regular' | 'expanded' {
  if (widget.w <= 4 || widget.h <= 4) return 'compact'
  if (widget.w >= 9 && widget.h >= 8) return 'expanded'
  return 'regular'
}
