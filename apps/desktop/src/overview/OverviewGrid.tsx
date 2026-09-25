import type { DashboardDto, UpdateDashboardLayoutDto } from '@aera/contracts'
import type { OverviewWidgetType } from '@aera/domain'
import { useI18n } from '@aera/ui'
import { useMemo } from 'react'
import {
  Responsive,
  WidthProvider,
  type Layout,
  type ResponsiveLayouts,
} from 'react-grid-layout/legacy'
import type { RevenueDto } from '@aera/contracts'
import { WidgetFrame } from './WidgetFrame'
import { applyGridLayout, nudgeWidget, toGridLayout } from './layout'
import { OVERVIEW_WIDGET_REGISTRY } from './registry'
import { OverviewWidgetContent, WidgetErrorBoundary } from './widgets'

const ResponsiveGrid = WidthProvider(Responsive)

type Breakpoint = 'xl' | 'l' | 'm' | 's' | 'xs'

type Props = {
  dashboard: DashboardDto
  revenue: RevenueDto | undefined
  layout: UpdateDashboardLayoutDto
  editMode: boolean
  onLayoutChange: (layout: UpdateDashboardLayoutDto) => void
  onHide: (type: OverviewWidgetType) => void
  onConfigure: (type: OverviewWidgetType) => void
}

function stackedLayout(layout: Layout): Layout {
  let y = 0
  return layout.map((item) => {
    const next = {
      ...item,
      x: 0,
      y,
      w: 1,
      minW: 1,
      maxW: 1,
      isResizable: false,
    }
    y += Math.max(1, item.h)
    return next
  })
}

export function OverviewGrid({
  dashboard,
  revenue,
  layout,
  editMode,
  onLayoutChange,
  onHide,
  onConfigure,
}: Props) {
  const { t } = useI18n()
  const desktopLayout = useMemo(() => toGridLayout(layout), [layout])
  const layouts = useMemo<ResponsiveLayouts<Breakpoint>>(
    () => ({
      xl: desktopLayout,
      l: desktopLayout,
      m: desktopLayout,
      s: desktopLayout,
      xs: stackedLayout(desktopLayout),
    }),
    [desktopLayout],
  )

  const commitGrid = (grid: Layout) => {
    if (!editMode) return
    onLayoutChange(applyGridLayout(layout, grid))
  }

  return (
    <ResponsiveGrid
      className={`overview-layout-grid ${editMode ? 'is-editing' : ''}`}
      layouts={layouts}
      breakpoints={{ xl: 1600, l: 1440, m: 1200, s: 1024, xs: 0 }}
      cols={{ xl: 12, l: 12, m: 12, s: 12, xs: 1 }}
      rowHeight={32}
      margin={{ xl: [14, 14], l: [14, 14], m: [12, 12], s: [10, 10], xs: [10, 10] }}
      containerPadding={{ xl: [0, 0], l: [0, 0], m: [0, 0], s: [0, 0], xs: [0, 0] }}
      compactType="vertical"
      preventCollision={false}
      allowOverlap={false}
      isDraggable={editMode}
      isResizable={editMode}
      draggableHandle=".overview-widget-drag-handle"
      draggableCancel=".overview-widget-interactive, a, input, select, textarea"
      resizeHandles={['se']}
      useCSSTransforms
      onDragStop={commitGrid}
      onResizeStop={commitGrid}
    >
      {layout.widgets
        .filter((widget) => widget.visible)
        .map((widget) => {
          const definition = OVERVIEW_WIDGET_REGISTRY[widget.type]
          return (
            <WidgetFrame
              key={widget.id}
              widget={widget}
              definition={definition}
              editMode={editMode}
              onHide={() => onHide(widget.type)}
              onConfigure={() => onConfigure(widget.type)}
              onNudge={(dx, dy) => onLayoutChange(nudgeWidget(layout, widget.type, dx, dy))}
            >
              <WidgetErrorBoundary
                errorTitle={t('overview.edit.widgetError', {
                  widget: t(definition.titleKey),
                })}
                retryLabel={t('overview.edit.retry')}
              >
                <OverviewWidgetContent dashboard={dashboard} revenue={revenue} widget={widget} />
              </WidgetErrorBoundary>
            </WidgetFrame>
          )
        })}
    </ResponsiveGrid>
  )
}
