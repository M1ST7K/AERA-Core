import { useI18n } from '@aera/ui'
import { forwardRef, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react'
import type { DashboardWidgetLayoutDto } from '@aera/contracts'
import type { OverviewWidgetDefinition } from './registry'

type Props = HTMLAttributes<HTMLDivElement> & {
  widget: DashboardWidgetLayoutDto
  definition: OverviewWidgetDefinition
  editMode: boolean
  onHide: () => void
  onConfigure: () => void
  onNudge: (dx: number, dy: number) => void
  children: ReactNode
}

export const WidgetFrame = forwardRef<HTMLDivElement, Props>(function WidgetFrame(
  {
    widget,
    definition,
    editMode,
    onHide,
    onConfigure,
    onNudge,
    children,
    className,
    style,
    ...divProps
  },
  ref,
) {
  const { t } = useI18n()

  const onHandleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const delta =
      event.key === 'ArrowLeft'
        ? [-1, 0]
        : event.key === 'ArrowRight'
          ? [1, 0]
          : event.key === 'ArrowUp'
            ? [0, -1]
            : event.key === 'ArrowDown'
              ? [0, 1]
              : null
    if (!delta) return
    event.preventDefault()
    onNudge(delta[0]!, delta[1]!)
  }

  return (
    <div
      ref={ref}
      className={`overview-widget-frame ${editMode ? 'is-editing' : ''} ${className ?? ''}`}
      style={style}
      data-widget-type={widget.type}
      {...divProps}
    >
      {editMode && (
        <div className="overview-widget-chrome">
          <button
            type="button"
            className="overview-widget-drag-handle"
            aria-label={t('overview.edit.drag', { widget: t(definition.titleKey) })}
            onKeyDown={onHandleKeyDown}
          >
            <span aria-hidden="true">⠿</span>
          </button>
          <span className="overview-widget-chrome__title">{t(definition.titleKey)}</span>
          <div className="overview-widget-chrome__actions">
            {definition.configurable && (
              <button
                type="button"
                className="overview-widget-icon-button overview-widget-interactive"
                aria-label={t('overview.edit.configure')}
                onClick={onConfigure}
              >
                ⚙
              </button>
            )}
            {definition.hideable && (
              <button
                type="button"
                className="overview-widget-icon-button overview-widget-interactive"
                aria-label={t('overview.edit.hide')}
                onClick={onHide}
              >
                ×
              </button>
            )}
          </div>
        </div>
      )}
      <div className="overview-widget-frame__content">{children}</div>
    </div>
  )
})
