import {
  MemoryClientRiskEpisodeStore,
  type CommerceBookStore,
  type CrmStore,
} from '@aera/db'
import {
  commitWork,
  emptyWorkState,
  WorkEngine,
  type WorkGateway,
  type WorkState,
  type Workspace,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'
import { runClientRiskActions } from './client-risk'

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

function memoryWork(): { gateway: WorkGateway; snapshot: () => WorkState } {
  let state = emptyWorkState()
  let sequence = 0
  const context = () => ({
    now: NOW.toISOString(),
    id: () => `wrk_${++sequence}`,
  })
  const gateway: WorkGateway = {
    read: async (fn) => fn(new WorkEngine(structuredClone(state), context())),
    commit: (idempotency, fn) =>
      commitWork(
        async () => structuredClone(state),
        async (next) => {
          state = structuredClone(next)
        },
        context(),
        idempotency,
        fn,
      ),
  }
  return { gateway, snapshot: () => structuredClone(state) }
}

const commerce = {
  all: async (_workspaceId: string, kind: string) =>
    kind === 'invoice'
      ? [
          {
            id: 'invoice-secret',
            companyId: 'company-secret',
            contactId: null,
            status: 'issued',
            dueDate: '2026-09-01',
          },
        ]
      : [],
} as unknown as CommerceBookStore

const crm = {
  getRecords: async (_workspaceId: string, type: string, ids: string[]) =>
    type === 'company' && ids.includes('company-secret')
      ? [
          {
            id: 'company-secret',
            objectType: 'company',
            name: 'Секретный клиент',
            ownerUserId: 'manager-1',
            deletedAt: null,
          },
        ]
      : [],
} as unknown as CrmStore

function repository(work: WorkGateway) {
  return {
    customerLifecycle: {
      listSubjects: async () => [],
      listFeedback: async () => [],
      listHealth: async () => [],
    },
    work: () => work,
  } as unknown as Pick<WorkspaceRepository, 'customerLifecycle' | 'work'>
}

describe('client risk manager action privacy', () => {
  it('creates an assigned task without CRM identity, record id, reasons or associations', async () => {
    const work = memoryWork()
    const signals = await runClientRiskActions(
      {
        commerce,
        crm,
        episodes: new MemoryClientRiskEpisodeStore(),
        isActiveMember: async (userId) => userId === 'manager-1',
      },
      repository(work.gateway),
      workspace,
      'ru',
      NOW,
    )

    expect(signals).toHaveLength(1)
    expect(signals[0]?.link).toContain('company-secret')

    const state = work.snapshot()
    expect(state.tasks).toHaveLength(1)
    expect(state.tasks[0]).toMatchObject({
      title: 'Клиент в риске оттока',
      ownerId: 'manager-1',
      origin: 'system',
      body: 'Свяжитесь с клиентом из сигнала AERA и зафиксируйте результат в задаче.',
    })
    const publicTaskText = JSON.stringify(state.tasks[0])
    expect(publicTaskText).not.toContain('company-secret')
    expect(publicTaskText).not.toContain('invoice-secret')
    expect(publicTaskText).not.toContain('Секретный клиент')
    expect(state.links.some((link) => link.fromType === 'task')).toBe(false)
  })

  it('does not create an unassigned workspace-visible task when the CRM owner is inactive', async () => {
    const work = memoryWork()
    const signals = await runClientRiskActions(
      {
        commerce,
        crm,
        episodes: new MemoryClientRiskEpisodeStore(),
        isActiveMember: async () => false,
      },
      repository(work.gateway),
      workspace,
      'ru',
      NOW,
    )

    expect(signals).toHaveLength(1)
    expect(work.snapshot().tasks).toHaveLength(0)
    expect(work.snapshot().idempotency).toHaveLength(0)
  })
})
