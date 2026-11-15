import { describe, expect, it } from 'vitest'
import type { Connection, DataQualityIssue } from '@aera/domain'
import { activeDataQualityIssues, degradedMetricKeys } from './index'

const issue = (id: string, connectionId?: string): DataQualityIssue => ({
  id,
  workspaceId: 'ws_one',
  section: 'mapping',
  code: 'MAPPING_REQUIRED',
  severity: 'high',
  ...(connectionId ? { connectionId } : {}),
  affectedMetrics: ['completed_outcomes'],
  messageKey: 'dq.unmappedStatus',
  messageParams: {},
  recommendedActionKey: 'dq.action.mapStatus',
  firstSeenAt: '2026-11-08T00:00:00.000Z',
  lastSeenAt: '2026-11-11T00:00:00.000Z',
  occurrences: 7,
})
const connection = (id: string, status: 'disconnected' | 'healthy'): Connection =>
  ({ id, health: { status } } as Connection)

describe('active data quality incidents', () => {
  it('preserves global and active issues while removing disconnected and orphaned source warnings', () => {
    const items = [
      issue('disconnected', 'conn_old'),
      issue('active', 'conn_current'),
      issue('missing', 'conn_not_in_current_workspace'),
      issue('workspace'),
    ]
    const filtered = activeDataQualityIssues(items, [
      connection('conn_old', 'disconnected'),
      connection('conn_current', 'healthy'),
    ])
    expect(filtered.map((item) => item.id)).toEqual(['active', 'workspace'])
    expect(items).toHaveLength(4)
    // A disconnected source must not affect KPI trust or the active incident count.
    expect(degradedMetricKeys(filtered)).toEqual(new Set(['completed_outcomes']))
    expect(degradedMetricKeys(activeDataQualityIssues(items.slice(0, 1), [
      connection('conn_old', 'disconnected'),
    ]))).toEqual(new Set())
  })

  it('keeps current errors even when their lastSeenAt is old; age alone is not resolution', () => {
    expect(activeDataQualityIssues([issue('revoked', 'conn_current')], [
      connection('conn_current', 'healthy'),
    ])).toHaveLength(1)
  })

  it('does not reintroduce inactive incidents after a connection changes state', () => {
    const rows = [issue('old', 'conn_old')]
    expect(activeDataQualityIssues(rows, [connection('conn_old', 'healthy')])).toHaveLength(1)
    expect(activeDataQualityIssues(rows, [connection('conn_old', 'disconnected')])).toHaveLength(0)
    expect(activeDataQualityIssues(rows, [connection('conn_old', 'healthy')])).toHaveLength(1)
  })
})
