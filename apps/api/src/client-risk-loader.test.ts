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

const emptyCommerce = { all: async () => [] } as unknown as CommerceBookStore

describe('client risk loader', () => {
  it('includes ticket-only and explicitly linked lifecycle-only clients with no commerce documents', async () => {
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
        listSubjects: async () => [
          {
            id: 'sub-nps',
            displayName: 'NPS subject',
            attributes: { crmCompanyId: 'company-nps' },
            updatedAt: '2026-10-29T12:00:00.000Z',
          },
        ],
        listFeedback: async () => [
          {
            id: 'nps-1',
            kind: 'nps',
            score: 4,
            ticketId: null,
            subjectId: 'sub-nps',
            respondedAt: '2026-10-29T12:00:00.000Z',
          },
        ],
        listHealth: async () => [],
      },
    } as unknown as Pick<WorkspaceRepository, 'customerLifecycle'>

    const result = await loadClientRisk({ commerce: emptyCommerce, crm, desk }, repo, workspace, NOW)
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

  it('aggregates company and contact lifecycle health instead of overwriting the client score', async () => {
    const crm = {
      getRecords: async (_workspaceId: string, type: string, ids: string[]) => {
        if (type === 'contact' && ids.includes('contact-health'))
          return [
            {
              id: 'contact-health',
              objectType: 'contact',
              firstName: 'Иван',
              lastName: null,
              email: null,
              primaryCompanyId: 'company-health',
              ownerUserId: 'manager',
              deletedAt: null,
            },
          ]
        if (type === 'company' && ids.includes('company-health'))
          return [
            {
              id: 'company-health',
              objectType: 'company',
              name: 'Health company',
              ownerUserId: 'manager',
              deletedAt: null,
            },
          ]
        return []
      },
    } as unknown as CrmStore
    const repo = {
      customerLifecycle: {
        listSubjects: async () => [
          {
            id: 'sub-company',
            displayName: 'Company subject',
            attributes: { crmCompanyId: 'company-health' },
            updatedAt: '2026-10-20T12:00:00.000Z',
          },
          {
            id: 'sub-contact',
            displayName: 'Contact subject',
            attributes: { crmContactId: 'contact-health' },
            updatedAt: '2026-10-21T12:00:00.000Z',
          },
        ],
        listFeedback: async () => [
          {
            id: 'nps-contact',
            kind: 'nps',
            score: 9,
            ticketId: null,
            subjectId: 'sub-contact',
            respondedAt: '2026-10-29T12:00:00.000Z',
          },
        ],
        listHealth: async () => [
          {
            id: 'health-company',
            subjectId: 'sub-company',
            factor: 'usage',
            evidence: 'usage dropped',
            weight: 20,
            recordedAt: '2026-10-28T12:00:00.000Z',
          },
        ],
      },
    } as unknown as Pick<WorkspaceRepository, 'customerLifecycle'>

    const result = await loadClientRisk({ commerce: emptyCommerce, crm }, repo, workspace, NOW)
    expect(result.items).toHaveLength(1)
    expect(result.items[0]?.ref).toEqual({ type: 'company', id: 'company-health' })
    expect(result.items[0]?.state).toBe('churn_risk')
    expect(result.items[0]?.reasons).toContainEqual({ code: 'low_health', score: 20 })
    expect(result.items[0]?.reasons.map((reason) => reason.code)).not.toContain('nps_detractor')
  })

  it('retains payment and refund history after the source invoice is voided', async () => {
    const commerce = {
      all: async (_workspaceId: string, kind: string) => {
        if (kind === 'invoice')
          return [
            {
              id: 'invoice-void',
              companyId: 'company-payments',
              contactId: null,
              status: 'void',
              dueDate: '2026-07-01',
            },
          ]
        if (kind === 'payment')
          return [
            {
              id: 'payment-old',
              invoiceId: 'invoice-void',
              kind: 'payment',
              amountMinor: 10_000,
              currency: 'RUB',
              receivedAt: '2026-07-02T12:00:00.000Z',
              voidedAt: null,
            },
            {
              id: 'refund-new',
              invoiceId: 'invoice-void',
              kind: 'refund',
              amountMinor: 10_000,
              currency: 'RUB',
              receivedAt: '2026-10-20T12:00:00.000Z',
              voidedAt: null,
            },
          ]
        return []
      },
    } as unknown as CommerceBookStore
    const crm = {
      getRecords: async (_workspaceId: string, type: string, ids: string[]) =>
        type === 'company' && ids.includes('company-payments')
          ? [
              {
                id: 'company-payments',
                objectType: 'company',
                name: 'Payment history',
                ownerUserId: 'manager',
                deletedAt: null,
              },
            ]
          : [],
    } as unknown as CrmStore
    const repo = {
      customerLifecycle: {
        listSubjects: async () => [],
        listFeedback: async () => [],
        listHealth: async () => [],
      },
    } as unknown as Pick<WorkspaceRepository, 'customerLifecycle'>

    const result = await loadClientRisk({ commerce, crm }, repo, workspace, NOW)
    expect(result.items).toHaveLength(1)
    expect(result.items[0]?.ref.id).toBe('company-payments')
    expect(result.items[0]?.paid).toEqual({
      currency: 'RUB',
      previousMinor: 10_000,
      recentMinor: -10_000,
    })
  })
})
