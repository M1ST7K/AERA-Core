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

describe('ticket-linked client risk feedback', () => {
  it('resolves NPS with subjectId=null through a resolved ticket CRM relationship', async () => {
    const commerce = { all: async () => [] } as unknown as CommerceBookStore
    const crm = {
      getRecords: async (_workspaceId: string, type: string, ids: string[]) =>
        type === 'company' && ids.includes('company-resolved-nps')
          ? [
              {
                id: 'company-resolved-nps',
                objectType: 'company',
                name: 'Resolved ticket client',
                ownerUserId: 'manager-1',
                deletedAt: null,
              },
            ]
          : [],
    } as unknown as CrmStore
    const desk = {
      // The NPS ticket is resolved, so it must not depend on the breached/open ticket scan.
      listTickets: async () => ({ items: [], nextCursor: null }),
      getTicket: async (_workspaceId: string, ticketId: string) =>
        ticketId === 'ticket-resolved'
          ? {
              id: 'ticket-resolved',
              companyId: 'company-resolved-nps',
              contactId: null,
              status: 'resolved',
              closedAt: '2026-10-29T10:00:00.000Z',
            }
          : undefined,
    } as unknown as ServiceDeskStore
    const repo = {
      customerLifecycle: {
        listSubjects: async () => [],
        listFeedback: async () => [
          {
            id: 'nps-ticket-only',
            kind: 'nps',
            score: 3,
            ticketId: 'ticket-resolved',
            subjectId: null,
            respondedAt: '2026-10-29T09:00:00.000Z',
          },
        ],
        listHealth: async () => [],
      },
    } as unknown as Pick<WorkspaceRepository, 'customerLifecycle'>

    const result = await loadClientRisk({ commerce, crm, desk }, repo, workspace, NOW)

    expect(result.items).toHaveLength(1)
    expect(result.items[0]?.ref).toEqual({ type: 'company', id: 'company-resolved-nps' })
    expect(result.items[0]?.state).toBe('churn_risk')
    expect(result.items[0]?.reasons).toContainEqual({
      code: 'nps_detractor',
      responseId: 'nps-ticket-only',
      score: 3,
    })
  })
})
