import { describe, expect, it } from 'vitest'
import { METRIC_KEYS } from './analyze'
import { metricDefinition, metricDefinitions } from './registry'

describe('metric registry', () => {
  it('defines every canonical metric exactly once', () => {
    const definitions = metricDefinitions()
    expect(definitions.map((item) => item.key).sort()).toEqual([...METRIC_KEYS].sort())
    expect(new Set(definitions.map((item) => item.key)).size).toBe(METRIC_KEYS.length)
  })

  it('keeps missing data explicit and money in workspace base currency', () => {
    for (const item of metricDefinitions()) {
      expect(item.nullBehavior).toBe('unavailable')
      expect(item.version).toBeGreaterThan(0)
      expect(item.formula.length).toBeGreaterThan(0)
      if (item.unit === 'money') expect(item.currencyBehavior).toBe('workspace_base')
    }
  })

  it('marks attribution and mixed revenue ratios as cross-source', () => {
    expect(metricDefinition('revenue_attribution_coverage')).toMatchObject({
      crossSource: true,
      sourceRequirements: ['payments', 'webSessions', 'identity_links'],
    })
    expect(metricDefinition('lead_to_completed_rate')?.allowedDimensions).toContain(
      'acquisition_channel',
    )
  })
})
