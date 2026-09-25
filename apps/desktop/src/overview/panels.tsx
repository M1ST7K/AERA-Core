import type { DashboardDto, UpdateDashboardLayoutDto } from '@aera/contracts'
import { OVERVIEW_KPI_METRIC_KEYS, type OverviewWidgetType } from '@aera/domain'
import { useI18n } from '@aera/ui'
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { OVERVIEW_WIDGET_DEFINITIONS, OVERVIEW_WIDGET_REGISTRY } from './registry'

type DrawerProps = {
  open: boolean
  title: string
  triggerRef?: RefObject<HTMLButtonElement | null>
  onClose: () => void
  children: React.ReactNode
}

function Drawer({ open, title, triggerRef, onClose, children }: DrawerProps) {
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const previous = document.activeElement as HTMLElement | null
    const trigger = triggerRef?.current ?? null
    closeRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      ;(trigger ?? previous)?.focus?.()
    }
  }, [open, onClose, triggerRef])

  if (!open) return null
  return (
    <div className="overview-drawer-backdrop" role="presentation" onMouseDown={onClose}>
      <aside
        className="overview-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="overview-drawer__head">
          <h2>{title}</h2>
          <button
            ref={closeRef}
            type="button"
            className="overview-widget-icon-button"
            aria-label="Закрыть"
            onClick={onClose}
          >
            ×
          </button>
        </div>
        {children}
      </aside>
    </div>
  )
}

export function WidgetLibrary({
  open,
  layout,
  triggerRef,
  onClose,
  onAdd,
}: {
  open: boolean
  layout: UpdateDashboardLayoutDto
  triggerRef: RefObject<HTMLButtonElement | null>
  onClose: () => void
  onAdd: (type: OverviewWidgetType) => void
}) {
  const { t } = useI18n()
  const [search, setSearch] = useState('')
  const needle = search.trim().toLocaleLowerCase('ru')
  const visibleTypes = new Set(
    layout.widgets.filter((widget) => widget.visible).map((widget) => widget.type),
  )
  const definitions = OVERVIEW_WIDGET_DEFINITIONS.filter((definition) => {
    if (!needle) return true
    return [t(definition.titleKey), t(definition.descriptionKey)]
      .join(' ')
      .toLocaleLowerCase('ru')
      .includes(needle)
  })

  return (
    <Drawer
      open={open}
      title={t('overview.edit.library')}
      triggerRef={triggerRef}
      onClose={onClose}
    >
      <label className="overview-library-search">
        <span className="sr-only">{t('overview.edit.librarySearch')}</span>
        <input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={t('overview.edit.librarySearch')}
        />
      </label>
      <div className="overview-library-list">
        {definitions.map((definition) => {
          const added = visibleTypes.has(definition.type)
          return (
            <article className="overview-library-item" key={definition.type}>
              <div className="overview-library-item__icon" aria-hidden="true">
                {definition.type === 'aera_intelligence' ? '✦' : '◇'}
              </div>
              <div className="overview-library-item__copy">
                <strong>{t(definition.titleKey)}</strong>
                <p>{t(definition.descriptionKey)}</p>
                <small>{t(`overview.edit.category.${definition.category}`)}</small>
              </div>
              <button
                type="button"
                className="aera-button aera-button--secondary"
                disabled={added}
                onClick={() => {
                  onAdd(definition.type)
                  onClose()
                }}
              >
                {added ? t('overview.edit.added') : t('overview.edit.add')}
              </button>
            </article>
          )
        })}
      </div>
    </Drawer>
  )
}

function availableMetrics(dashboard: DashboardDto) {
  const map = new Map(
    [...dashboard.kpis, ...dashboard.summary].map((metric) => [metric.key, metric]),
  )
  return OVERVIEW_KPI_METRIC_KEYS.filter((key) => map.has(key))
}

export function WidgetConfigPanel({
  type,
  layout,
  dashboard,
  onClose,
  onChange,
}: {
  type: OverviewWidgetType | null
  layout: UpdateDashboardLayoutDto
  dashboard: DashboardDto
  onClose: () => void
  onChange: (type: OverviewWidgetType, config: Record<string, unknown>) => void
}) {
  const { t } = useI18n()
  const definition = type ? OVERVIEW_WIDGET_REGISTRY[type] : null
  const widget = type ? layout.widgets.find((item) => item.type === type) : null
  const metrics = useMemo(() => availableMetrics(dashboard), [dashboard])

  if (!type || !definition || !widget) return null

  return (
    <Drawer
      open
      title={t('overview.edit.configTitle', { widget: t(definition.titleKey) })}
      onClose={onClose}
    >
      {type === 'kpi_strip' && (
        <fieldset className="overview-config-fieldset">
          <legend>{t('overview.edit.kpiMetrics')}</legend>
          <p>{t('overview.edit.kpiHint')}</p>
          <div className="overview-config-options">
            {metrics.map((metricKey) => {
              const selected = Array.isArray(widget.config['metricKeys'])
                ? widget.config['metricKeys'].filter(
                    (key): key is string => typeof key === 'string',
                  )
                : []
              const checked = selected.includes(metricKey)
              return (
                <label key={metricKey}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={checked && selected.length <= 2}
                    onChange={(event) => {
                      const next = event.target.checked
                        ? [...selected, metricKey].slice(0, 6)
                        : selected.filter((key) => key !== metricKey)
                      onChange(type, { metricKeys: next })
                    }}
                  />
                  <span>{t(`metric.${metricKey}`)}</span>
                </label>
              )
            })}
          </div>
        </fieldset>
      )}

      {(type === 'connection_health' || type === 'recent_activity') && (
        <label className="field overview-config-select">
          <span>{t('overview.edit.rowCount')}</span>
          <select
            value={
              typeof widget.config['maxRows'] === 'number' ? String(widget.config['maxRows']) : '5'
            }
            onChange={(event) => onChange(type, { maxRows: Number(event.target.value) })}
          >
            {[3, 4, 5, 6, 7, 8].map((count) => (
              <option key={count} value={count}>
                {count}
              </option>
            ))}
          </select>
        </label>
      )}
    </Drawer>
  )
}
