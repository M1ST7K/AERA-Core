import { CALL_ANALYSIS_SLICE_ID, type ReportSubscription } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  configureCallAnalysisReportStats,
  renderReport,
  resolveReportSlice,
} from './report-subscriptions'

const repo = {
  workspaceId: 'ws_call_reports',
  getWorkspace: async () => ({
    id: 'ws_call_reports',
    name: 'AERA Test',
    locale: 'ru-RU',
    status: 'active',
    entitlements: { historyDays: 365 },
  }),
} as unknown as WorkspaceRepository

const subscription: ReportSubscription = {
  id: 'rs_calls',
  workspaceId: 'ws_call_reports',
  ownerUserId: 'user_owner',
  name: 'Вечерний разбор звонков',
  sliceType: 'call_analysis',
  sliceId: CALL_ANALYSIS_SLICE_ID,
  frequency: 'daily',
  localTime: '20:00',
  timezone: 'Europe/Moscow',
  weekday: null,
  dayOfMonth: null,
  deliveryChannel: 'telegram',
  recipientUserId: 'user_owner',
  enabled: true,
  status: 'active',
  invalidReason: null,
  nextRunAt: null,
  lastScheduledSlot: null,
  lastSuccessfulDeliveryAt: null,
  lastFailureAt: null,
  lastError: null,
  createdAt: '2026-10-31T00:00:00.000Z',
  updatedAt: '2026-10-31T00:00:00.000Z',
}

afterEach(() => configureCallAnalysisReportStats(undefined))

describe('call-analysis report production composition', () => {
  it('exposes and renders the slice after server composition even when scheduler deps were created earlier', async () => {
    const stats = vi.fn(async (_workspaceId: string, from: Date, to: Date) => ({
      from: from.toISOString(),
      to: to.toISOString(),
      received: 5,
      analyzed: 4,
      queued: 1,
      failed: 0,
      leadClasses: { hot: 1, warm: 2, cold: 1, not_a_lead: 0, unknown: 0 },
      outcomes: { won: 1, lost: 1, follow_up: 2, unknown: 0 },
      withNextStep: 3,
      empty: 0,
      emptyShare: 0,
    }))

    const before = await resolveReportSlice(
      {},
      repo,
      'call_analysis',
      CALL_ANALYSIS_SLICE_ID,
      'user_owner',
    )
    expect(before).toEqual({ ok: false, reason: 'SLICE_UNSUPPORTED' })

    configureCallAnalysisReportStats(stats)

    const slice = await resolveReportSlice(
      {},
      repo,
      'call_analysis',
      CALL_ANALYSIS_SLICE_ID,
      'user_owner',
    )
    expect(slice).toMatchObject({
      ok: true,
      type: 'call_analysis',
      id: CALL_ANALYSIS_SLICE_ID,
      name: 'Разбор звонков',
    })
    if (!slice.ok) throw new Error('CALL_ANALYSIS_SLICE_NOT_CONFIGURED')

    const rendered = await renderReport(
      {},
      repo,
      subscription,
      slice,
      '2026-10-31T17:00:00.000Z',
      'ru',
    )

    expect(stats).toHaveBeenCalledTimes(1)
    expect(stats.mock.calls[0]?.[0]).toBe('ws_call_reports')
    expect(rendered.text).toContain('Разобрано звонков: <b>4</b>')
    expect(rendered.text).toContain('Ещё в очереди: 1')
    expect(rendered.text).toContain('горячие 1')
    expect(rendered.text).toContain('Со следующим шагом: 3')
    expect(rendered.text).toContain('Доля пустых до распознавания: 0% (0)')
    expect(rendered.text).not.toContain('transcript')
  })
})
