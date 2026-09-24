import { defineCapabilities, type Connection, type ConnectorCapabilities } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { selectHomeKpis } from './index'

function conn(
  id: string,
  capabilities: ConnectorCapabilities,
  kind: Connection['kind'] = 'business',
): Connection {
  return {
    id,
    workspaceId: 'ws',
    kind,
    position: 1,
    providerKey: 'p',
    providerVersion: '1',
    displayName: id,
    accountDescriptor: id,
    category: 'other',
    capabilities,
    health: { status: 'healthy', errorCount: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
  }
}

const crm = defineCapabilities({ leads: true, opportunities: true, expectedValue: true })
const commerce = defineCapabilities({ orders: true, payments: true, verifiedRevenue: true })
const tracking = defineCapabilities({ webSessions: true })

describe('selectHomeKpis', () => {
  it('pipeline-only source never shows verified revenue', () => {
    const kpis = selectHomeKpis([conn('a', crm)])
    expect(kpis).not.toContain('verified_paid_revenue')
    expect(kpis[0]).toBe('expected_revenue')
    expect(kpis.length).toBeLessThanOrEqual(4)
  })

  it('payments source leads with verified revenue', () => {
    expect(selectHomeKpis([conn('a', crm), conn('b', commerce)])[0]).toBe('verified_paid_revenue')
  })

  it('tracking adds attribution coverage', () => {
    const kpis = selectHomeKpis([
      conn('a', crm),
      conn('b', commerce),
      conn('t', tracking, 'auxiliary'),
    ])
    expect(kpis).toEqual([
      'verified_paid_revenue',
      'completed_outcomes',
      'lead_to_completed_rate',
      'revenue_attribution_coverage',
    ])
  })

  it('no sources gives no KPIs rather than zeros', () => {
    expect(selectHomeKpis([])).toEqual([])
  })
})
