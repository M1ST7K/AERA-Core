import { describe, expect, it } from 'vitest'
import {
  applyGridLayout,
  cloneOverviewLayout,
  createDefaultOverviewLayout,
  hideWidget,
  isDefaultOverviewLayout,
  nudgeWidget,
  reconcileOverviewLayout,
  showWidget,
  updateWidgetConfig,
  widgetPresentation,
} from './layout'

describe('overview dashboard layout', () => {
  it('creates a stable, non-overlapping canonical layout', () => {
    const layout = createDefaultOverviewLayout()
    expect(layout.schemaVersion).toBe(1)
    expect(layout.dashboardId).toBe('overview')
    expect(layout.widgets).toHaveLength(8)
    expect(new Set(layout.widgets.map((widget) => widget.id)).size).toBe(8)
    expect(isDefaultOverviewLayout(layout)).toBe(true)
  })

  it('falls back safely when the stored schema is unsupported', () => {
    const defaults = createDefaultOverviewLayout()
    const migrated = reconcileOverviewLayout({
      ...defaults,
      schemaVersion: 999,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    expect(migrated).toEqual(defaults)
  })

  it('restores a missing widget without overwriting the remaining layout', () => {
    const defaults = createDefaultOverviewLayout()
    const withoutQuality = {
      ...defaults,
      widgets: defaults.widgets.filter((widget) => widget.type !== 'data_quality'),
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const migrated = reconcileOverviewLayout(withoutQuality)
    expect(migrated.widgets).toHaveLength(8)
    expect(migrated.widgets.some((widget) => widget.type === 'data_quality')).toBe(true)
  })

  it('hides and restores a hideable widget at a free position', () => {
    const defaults = createDefaultOverviewLayout()
    const hidden = hideWidget(defaults, 'recent_activity')
    expect(hidden.widgets.find((widget) => widget.type === 'recent_activity')?.visible).toBe(false)

    const restored = showWidget(hidden, 'recent_activity')
    expect(restored.widgets.find((widget) => widget.type === 'recent_activity')?.visible).toBe(true)
  })

  it('never hides the required KPI strip', () => {
    const defaults = createDefaultOverviewLayout()
    const result = hideWidget(defaults, 'kpi_strip')
    expect(result.widgets.find((widget) => widget.type === 'kpi_strip')?.visible).toBe(true)
  })

  it('sanitizes widget configuration and preserves the minimum KPI count', () => {
    const defaults = createDefaultOverviewLayout()
    const configured = updateWidgetConfig(defaults, 'kpi_strip', {
      metricKeys: ['customers'],
      arbitrary: 'ignored',
    })
    const config = configured.widgets.find((widget) => widget.type === 'kpi_strip')?.config
    expect(config?.['metricKeys']).toHaveLength(4)
    expect(config?.['arbitrary']).toBeUndefined()
  })

  it('applies snapped grid coordinates without touching hidden widgets', () => {
    const hidden = hideWidget(createDefaultOverviewLayout(), 'data_quality')
    const moved = applyGridLayout(hidden, [
      {
        i: 'overview.business-pulse',
        x: 4,
        y: 3,
        w: 8,
        h: 7,
      },
    ])
    expect(moved.widgets.find((widget) => widget.type === 'business_pulse')).toMatchObject({
      x: 4,
      y: 3,
      w: 8,
      h: 7,
    })
    expect(moved.widgets.find((widget) => widget.type === 'data_quality')?.visible).toBe(false)
  })

  it('keyboard nudging refuses collisions', () => {
    const defaults = createDefaultOverviewLayout()
    const unchanged = nudgeWidget(defaults, 'action_required', -1, 0)
    expect(unchanged.widgets.find((widget) => widget.type === 'action_required')).toMatchObject({
      x: 8,
      y: 3,
    })
  })

  it('uses expanded presentation only when both width and height can support it', () => {
    const defaults = createDefaultOverviewLayout()
    const pulse = defaults.widgets.find((widget) => widget.type === 'business_pulse')!
    expect(widgetPresentation({ ...pulse, w: 9, h: 7 })).toBe('regular')
    expect(widgetPresentation({ ...pulse, w: 9, h: 8 })).toBe('expanded')
    expect(widgetPresentation({ ...pulse, w: 4, h: 8 })).toBe('compact')
  })

  it('clones transaction baselines exactly', () => {
    const defaults = createDefaultOverviewLayout()
    const baseline = cloneOverviewLayout(defaults)
    const changed = hideWidget(defaults, 'performance')
    expect(baseline).not.toBe(defaults)
    expect(baseline.widgets.find((widget) => widget.type === 'performance')?.visible).toBe(true)
    expect(changed.widgets.find((widget) => widget.type === 'performance')?.visible).toBe(false)
  })
})
