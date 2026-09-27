import { Card, EmptyState, Spinner, formatAgo, useI18n } from '@aera/ui'
import type { UpdateDashboardLayoutDto } from '@aera/contracts'
import type { OverviewWidgetType } from '@aera/domain'
import { useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useDashboard, useDashboardLayout, useRevenue, useSaveDashboardLayout } from '../queries'
import { useWorkspace } from '../state'
import { SyncStateBadge } from './common'
import { DefaultOverviewComposition } from '../overview/DefaultOverviewComposition'
import { OverviewGrid } from '../overview/OverviewGrid'
import {
  cloneOverviewLayout,
  createDefaultOverviewLayout,
  hideWidget,
  isDefaultOverviewLayout,
  reconcileOverviewLayout,
  showWidget,
  updateWidgetConfig,
} from '../overview/layout'
import { WidgetConfigPanel, WidgetLibrary } from '../overview/panels'
import { connectSelfTestSource } from '../self-test-source'

function sameLayout(a: UpdateDashboardLayoutDto, b: UpdateDashboardLayoutDto): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export function OverviewPage() {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const dashboardQuery = useDashboard()
  const revenue = useRevenue()
  const layoutQuery = useDashboardLayout()
  const saveLayout = useSaveDashboardLayout()
  const queryClient = useQueryClient()

  const serverLayout = reconcileOverviewLayout(layoutQuery.data?.layout)
  const [draftLayout, setDraftLayout] = useState<UpdateDashboardLayoutDto>(() =>
    createDefaultOverviewLayout(),
  )
  const [baselineLayout, setBaselineLayout] = useState<UpdateDashboardLayoutDto>(() =>
    createDefaultOverviewLayout(),
  )
  const [editMode, setEditMode] = useState(false)
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [configuring, setConfiguring] = useState<OverviewWidgetType | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [saveFailed, setSaveFailed] = useState(false)
  const [resetConfirm, setResetConfirm] = useState(false)
  const [selfTestBusy, setSelfTestBusy] = useState(false)
  const [selfTestError, setSelfTestError] = useState(false)
  const addWidgetRef = useRef<HTMLButtonElement>(null)

  const dirty = editMode && !sameLayout(draftLayout, baselineLayout)

  useEffect(() => {
    if (!dirty) return
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [dirty])

  const beginEdit = () => {
    const snapshot = cloneOverviewLayout(serverLayout)
    setBaselineLayout(snapshot)
    setDraftLayout(cloneOverviewLayout(snapshot))
    setEditMode(true)
    setSaveFailed(false)
    setFeedback(null)
  }

  const cancelEdit = () => {
    setDraftLayout(cloneOverviewLayout(baselineLayout))
    setLibraryOpen(false)
    setConfiguring(null)
    setEditMode(false)
    setSaveFailed(false)
    setFeedback(t('overview.edit.cancelled'))
  }

  const save = async () => {
    setSaveFailed(false)
    try {
      const result = await saveLayout.mutateAsync(draftLayout)
      const persisted = reconcileOverviewLayout(result.layout)
      setDraftLayout(persisted)
      setBaselineLayout(persisted)
      setLibraryOpen(false)
      setConfiguring(null)
      setEditMode(false)
      setFeedback(t('overview.edit.saved'))
    } catch {
      setSaveFailed(true)
    }
  }

  const connectTestData = async () => {
    setSelfTestBusy(true)
    setSelfTestError(false)
    try {
      await connectSelfTestSource(workspace.id)
      await queryClient.invalidateQueries({ queryKey: ['connections', workspace.id] })
      await queryClient.invalidateQueries({ queryKey: ['revenue', workspace.id] })
      await queryClient.invalidateQueries({ queryKey: ['dashboard', workspace.id] })
      await dashboardQuery.refetch()
    } catch (error) {
      console.error('[overview] self-test source activation failed', error)
      setSelfTestError(true)
    } finally {
      setSelfTestBusy(false)
    }
  }

  const updateDraft = (next: UpdateDashboardLayoutDto) => {
    setDraftLayout(next)
    setSaveFailed(false)
  }

  if (dashboardQuery.isPending) return <Spinner label={t('app.loading')} />
  if (dashboardQuery.isError) {
    return (
      <div className="page overview-page">
        <Card>
          <EmptyState
            title={t('app.apiUnavailable.title')}
            body={t('app.apiUnavailable.body', { url: '' })}
            action={
              <button
                type="button"
                className="aera-button"
                onClick={() => void dashboardQuery.refetch()}
              >
                {t('app.retry')}
              </button>
            }
          />
        </Card>
      </div>
    )
  }

  const d = dashboardQuery.data
  const now = new Date(d.generatedAt)
  const business = d.connections.filter((connection) => connection.kind === 'business')

  if (business.length === 0 && !d.workspace.isDemo) {
    return (
      <div className="page overview-page">
        <div className="overview-welcome">
          <div>
            <h1>{t('overview.welcome')}</h1>
            <p>{t('overview.welcomeEmpty')}</p>
          </div>
        </div>
        <Card>
          <EmptyState
            title={t('overview.empty.title')}
            body={t('overview.empty.body', {
              count: workspace.expectedBusinessSources ?? 1,
            })}
            action={
              workspace.role !== 'viewer' ? (
                <div className="overview-empty-actions">
                  <button
                    type="button"
                    className="aera-button"
                    disabled={selfTestBusy}
                    onClick={() => void connectTestData()}
                    data-testid="overview-connect-self-test"
                  >
                    {selfTestBusy
                      ? t('overview.empty.testConnecting')
                      : t('overview.empty.testConnect')}
                  </button>
                  <Link
                    to="/integrations/new"
                    className="aera-button aera-button--secondary"
                    data-testid="overview-add-source"
                  >
                    {t('integrations.addSource')}
                  </Link>
                  <small>{t('overview.empty.testHint')}</small>
                  {selfTestError && (
                    <span className="form-error" role="alert">
                      {t('overview.empty.testFailed')}
                    </span>
                  )}
                </div>
              ) : undefined
            }
          />
        </Card>
      </div>
    )
  }

  const lastSyncs = business
    .map((connection) => connection.lastSyncAt)
    .filter((value): value is string => value !== null)
  const newest = lastSyncs.length ? lastSyncs.reduce((a, b) => (a > b ? a : b)) : null
  const syncing = business.filter(
    (connection) => connection.syncState === 'queued' || connection.syncState === 'syncing',
  )
  const healthyCount = d.connections.filter(
    (connection) => connection.status === 'healthy' && !connection.stale,
  ).length

  const activeLayout = editMode ? draftLayout : serverLayout
  const normalUsesCanonicalComposition = !editMode && isDefaultOverviewLayout(serverLayout)
  const layoutReady = layoutQuery.isSuccess || layoutQuery.isError

  return (
    <div className={`page overview-page ${editMode ? 'is-widget-editing' : ''}`}>
      <div className="overview-welcome">
        <div>
          <h1>{t('overview.welcome')}</h1>
          <p>{t('overview.welcomeBody', { workspace: d.workspace.name })}</p>
        </div>

        <div className="overview-welcome__actions">
          {!editMode ? (
            <button
              type="button"
              className="aera-button aera-button--secondary overview-edit-entry"
              onClick={beginEdit}
              disabled={!layoutReady}
              data-testid="overview-edit-widgets"
            >
              {t('overview.editWidgets')}
            </button>
          ) : (
            <div
              className="overview-edit-toolbar"
              role="toolbar"
              aria-label={t('overview.edit.toolbar')}
            >
              <button
                type="button"
                className="aera-button aera-button--secondary"
                onClick={cancelEdit}
              >
                {t('overview.edit.cancel')}
              </button>
              <button
                ref={addWidgetRef}
                type="button"
                className="aera-button aera-button--secondary"
                onClick={() => setLibraryOpen(true)}
              >
                {t('overview.edit.addWidget')}
              </button>
              <button
                type="button"
                className="aera-button aera-button--secondary"
                onClick={() => setResetConfirm(true)}
              >
                {t('overview.edit.reset')}
              </button>
              <button
                type="button"
                className="aera-button"
                disabled={saveLayout.isPending}
                onClick={() => void save()}
                data-testid="overview-edit-done"
              >
                {saveLayout.isPending ? t('overview.edit.saving') : t('overview.edit.done')}
              </button>
            </div>
          )}

          {!editMode && (
            <div className="overview-sync-summary">
              <span className={healthyCount === d.connections.length ? 'is-good' : 'is-warn'} />
              <div>
                <strong>
                  {t('overview.systems', {
                    healthy: healthyCount,
                    total: d.connections.length,
                  })}
                </strong>
                <small>
                  {newest
                    ? t('overview.updatedShort', { ago: formatAgo(newest, now, t) ?? '' })
                    : t('unavailable.AWAITING_FIRST_SYNC')}
                </small>
              </div>
            </div>
          )}
        </div>
      </div>

      {syncing.length > 0 && (
        <div className="sync-banner">
          <SyncStateBadge state={syncing[0]!.syncState} />
          {t('overview.syncing', {
            names: syncing.map((connection) => connection.displayName).join(', '),
          })}
        </div>
      )}

      {feedback && !editMode && (
        <div className="overview-edit-feedback" role="status">
          {feedback}
        </div>
      )}

      {editMode && (
        <div className="overview-edit-hint">
          <span>{t('overview.edit.hint')}</span>
          {dirty && <strong>{t('overview.edit.unsaved')}</strong>}
        </div>
      )}

      {saveFailed && editMode && (
        <div className="overview-edit-save-error" role="alert">
          <span>{t('overview.edit.saveFailed')}</span>
          <button type="button" className="overview-inline-link" onClick={() => void save()}>
            {t('overview.edit.retry')}
          </button>
        </div>
      )}

      {!layoutReady ? (
        <div className="overview-layout-skeleton" aria-label={t('app.loading')}>
          <span />
          <span />
          <span />
          <span />
        </div>
      ) : normalUsesCanonicalComposition ? (
        <DefaultOverviewComposition dashboard={d} revenue={revenue.data} layout={serverLayout} />
      ) : (
        <OverviewGrid
          dashboard={d}
          revenue={revenue.data}
          layout={activeLayout}
          editMode={editMode}
          onLayoutChange={updateDraft}
          onHide={(type) => updateDraft(hideWidget(draftLayout, type))}
          onConfigure={(type) => setConfiguring(type)}
        />
      )}

      <WidgetLibrary
        open={libraryOpen}
        layout={draftLayout}
        triggerRef={addWidgetRef}
        onClose={() => setLibraryOpen(false)}
        onAdd={(type) => updateDraft(showWidget(draftLayout, type))}
      />

      <WidgetConfigPanel
        type={configuring}
        layout={draftLayout}
        dashboard={d}
        onClose={() => setConfiguring(null)}
        onChange={(type, config) => updateDraft(updateWidgetConfig(draftLayout, type, config))}
      />

      {resetConfirm && (
        <div
          className="overview-confirm-backdrop"
          role="presentation"
          onMouseDown={() => setResetConfirm(false)}
        >
          <div
            className="overview-confirm"
            role="dialog"
            aria-modal="true"
            aria-labelledby="overview-reset-title"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <h2 id="overview-reset-title">{t('overview.edit.resetConfirmTitle')}</h2>
            <p>{t('overview.edit.resetConfirmBody')}</p>
            <div>
              <button
                type="button"
                className="aera-button aera-button--secondary"
                onClick={() => setResetConfirm(false)}
              >
                {t('overview.edit.cancel')}
              </button>
              <button
                type="button"
                className="aera-button"
                onClick={() => {
                  updateDraft(createDefaultOverviewLayout())
                  setResetConfirm(false)
                }}
              >
                {t('overview.edit.reset')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
