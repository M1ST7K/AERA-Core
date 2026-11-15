import { describe, expect, it } from 'vitest'
import type { Connection, DataQualityIssue } from '@aera/domain'
import { currentDataQualityIssues, degradedMetricKeys } from './index'

const connection = (id: string, status: string): Connection =>
  ({ id, health: { status } }) as Connection

const issue = (id: string, connectionId?: string): DataQualityIssue =>
  ({
    id, connectionId, section: 'mapping', code: 'MAPPING_REQUIRED',
    severity: 'high', affectedMetrics: ['completed_outcomes'],
  }) as DataQualityIssue

describe('active data quality issues', () => {
  it('excludes old disconnected and deleted source issues but preserves active and workspace issues', () => {
    const current = currentDataQualityIssues(
      [issue('old', 'disconnected'), issue('orphan', 'deleted'), issue('live', 'active'), issue('global')],
      [connection('disconnected', 'disconnected'), connection('active', 'action_required')],
    )
    expect(current.map((row) => row.id)).toEqual(['live', 'global'])
    expect(degradedMetricKeys(current).has('completed_outcomes')).toBe(true)
    expect(degradedMetricKeys(currentDataQualityIssues([issue('old', 'disconnected')], [
      connection('disconnected', 'disconnected'),
    ])).size).toBe(0)
  })
})
