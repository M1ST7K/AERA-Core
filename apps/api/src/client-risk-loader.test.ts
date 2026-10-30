import type { CommerceBookStore, CrmStore, ServiceDeskStore } from '@aera/db'
import type { Workspace } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'
import { loadClientRisk } from './client-risk'

const NOW = new Date('2026-10-30T12:00:00.000Z')
const workspace: Workspace = {
  id: 'ws',
  name: 'Workspace',
  status: 'active',
  baseCurrency: 'RUB',
  timezone: 'Europe/Moscow',
  locale: 'ru',
  isDemo: false,
  entitlements: {
    maxBusinessConnections: 3,
    maxUsers: 5,
    maxLocations: 3,
    historyDays: 90,
    aiEnabled: false,
    advancedInsights: false,
    exportEnabled: false,
  },
}

describe('client risk loader', () => {
  it('includes ticket-only and lifecycle-only clients with no commerce documents', async () => {
    const commerce = {
      all: async () => [],
    } as unknown as CommerceBookStore
    const companies = new Map([
      [
        'company-ticket',
        {
          id: 'company-ticket',
          objectType: 'company',
          name: 'Ticket only',
          ownerUserId: 'manager-1',
          deletedAt: null,
        },
      ],
      [
        'company-nps',
        {
          id: 'company-nps',
          objectType: 'company',
          name: 'NPS only',
          ownerUserId: 'manager-2',
          deletedAt: null,
        },
      ],
    ])
    const crm = {
      getRecords: async (_workspaceId: string, type: string, ids: string[]) =>
        type === 'company' ? ids.flatMap((id) => (companies.has(id) ? [companies.get(id)!] : [])) : [],
    } as unknown as CrmStore
    const desk = {
      listTickets: async () => ({
        items: [
          {
            id: 'ticket-1',
            companyId: 'company-ticket',
            contactId: null,
            resolutionDueAt: '2026-10-29T11:00:00.000Z',
          },
        ],
        nextCursor: null,
      }),
    } as unknown as ServiceDeskStore
    const repo = {
      customerLifecycle: {
        listFeedback: async () => [
          {
            id: 'nps-1',
            kind: 'nps',
            score: 4,
            ticketId: null,
            subjectId: 'company-nps',
            respondedAt: '2026-10-29T12:00:00.000Z',
          },
        ],
        listHealth: async () => [],
      },
    } as unknown as Pick<WorkspaceRepository, 'customerLifecycle'>

    const result = await loadClientRisk({ commerce, crm, desk }, repo, workspace, NOW)
    expect(result.items.map((item) => [item.ref.id, item.state])).toEqual([
      ['company-nps', 'churn_risk'],
      ['company-ticket', 'churn_risk'],
    ])
    expect(
      result.items.find((item) => item.ref.id === 'company-ticket')?.reasons.map((item) => item.code),
    ).toContain('breached_tickets')
    expect(
      result.items.find((item) => item.ref.id === 'company-nps')?.reasons.map((item) => item.code),
    ).toContain('nps_detractor')
  })
})
