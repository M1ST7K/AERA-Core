import { describe, expect, it } from 'vitest'
import {
  MVP_ENTITLEMENTS,
  type Connection,
  type CanonicalType,
} from '@aera/domain'
import type { CanonicalTimelineRow, WorkspaceRepository } from '@aera/ingestion'
import {
  askCanonicalTimeline, askTimelineQuestion, validAskTimelineArgs,
} from './ask-aera-timeline'

const NOW = new Date('2026-11-09T12:00:00.000Z')
const source = (id: string, workspaceId = 'ws_self', status = 'healthy'): Connection => ({
  id, workspaceId, health: { status },
} as unknown as Connection)
const evidence = (id: string, at: string, canonicalType: CanonicalType = 'order'):
  CanonicalTimelineRow => ({
  id, connectionId: 'source_a', canonicalType, state: 'completed',
  occurredAt: at, updatedAt: at,
})
function repoFor(input: {
  connections?: Connection[]
  rows?: CanonicalTimelineRow[]
  listCalled?: () => void
} = {}): WorkspaceRepository {
  const records = input.rows ?? [
    evidence('rec_3', '2026-11-08T09:00:00.000Z'),
    evidence('rec_2', '2026-11-08T09:00:00.000Z'),
    evidence('rec_1', '2026-11-07T09:00:00.000Z', 'payment'),
  ]
  return {
    workspaceId: 'ws_self',
    getWorkspace: async () => ({
      id: 'ws_self',
      entitlements: { ...MVP_ENTITLEMENTS, historyDays: 30 },
    }),
    listConnections: async () => input.connections ?? [
      source('source_a'), source('source_foreign', 'ws_other'),
    ],
    listRecords: async () => { throw new Error('Raw record materialization is forbidden') },
    listCanonicalTimeline: async (query: {
      connectionIds: string[]
      from: string; to: string; limit: number
      canonicalType?: CanonicalType
      beforeOccurredAt?: string; beforeId?: string
    }) => {
      input.listCalled?.()
      const matches = records.filter((row) =>
        query.connectionIds.includes(row.connectionId) &&
        (!query.canonicalType || row.canonicalType === query.canonicalType) &&
        row.occurredAt >= query.from && row.occurredAt < query.to &&
        (!query.beforeOccurredAt ||
          row.occurredAt < query.beforeOccurredAt ||
          (row.occurredAt === query.beforeOccurredAt && row.id < query.beforeId!)))
      return { rows: matches.slice(0, query.limit), hasMore: matches.length > query.limit }
    },
  } as unknown as WorkspaceRepository
}

describe('Ask AERA canonical timeline', () => {
  it('routes explicit recent-record questions, not general financial analytics', () => {
    expect(askTimelineQuestion('Покажи последние заказы за 7 дней')).toEqual({
      days: 7, canonicalType: 'order',
    })
    expect(askTimelineQuestion('Список последних платежей')).toEqual({
      days: 30, canonicalType: 'payment',
    })
    expect(askTimelineQuestion('Show recent products')).toEqual({
      days: 30, canonicalType: 'product_or_service',
    })
    expect(askTimelineQuestion('Покажи последние записи')).toEqual({ days: 30 })
    expect(askTimelineQuestion('Почему упала выручка?')).toBeNull()
    expect(askTimelineQuestion('Покажи рейтинг топ-товаров')).toBeNull()
    expect(askTimelineQuestion('Покажи все документы МойСклад')).toBeNull()
  })

  it('denies arbitrary fields, SQL, provider URLs and unmatched cursors', () => {
    expect(validAskTimelineArgs({ canonicalType: 'payment', limit: 20 })).toBe(true)
    expect(validAskTimelineArgs({ days: 365 })).toBe(false)
    expect(validAskTimelineArgs({ limit: 51 })).toBe(false)
    expect(validAskTimelineArgs({ fields: ['email'] })).toBe(false)
    expect(validAskTimelineArgs({ raw: true })).toBe(false)
    expect(validAskTimelineArgs({ url: 'https://example.com' })).toBe(false)
    expect(validAskTimelineArgs({ connectionId: '../../foreign' })).toBe(false)
    expect(validAskTimelineArgs({ canonicalType: 'sensitive_patient_record' })).toBe(false)
    expect(validAskTimelineArgs({ beforeId: 'rec_1' })).toBe(false)
    expect(validAskTimelineArgs({ beforeOccurredAt: NOW.toISOString() })).toBe(false)
    expect(validAskTimelineArgs({ after: 'source_a', connectionId: 'source_b' })).toBe(false)
    expect(validAskTimelineArgs({
      snapshotAt: NOW.toISOString(),
      beforeId: 'rec_1',
      beforeOccurredAt: '2026-11-08T09:00:00.000Z',
    })).toBe(true)
  })

  it('pages all canonical types with stable secondary ID and no raw record read', async () => {
    const repo = repoFor()
    const first = await askCanonicalTimeline({ repo, at: NOW, args: { limit: 1 } })
    expect(first).toMatchObject({
      provenance: 'stored_canonical_records',
      state: 'partial',
      returnedRows: 1,
      sourceBatchCount: 1,
      sourceCompletenessVerified: false,
      providerTokenPermissionsVerified: false,
      rawProviderFieldsAvailable: false,
      modelDisclosureAllowed: false,
    })
    expect(first.rows.map((row) => row.id)).toEqual(['rec_3'])
    expect(first.nextRowCursor).toEqual({
      beforeOccurredAt: '2026-11-08T09:00:00.000Z', beforeId: 'rec_3',
    })
    const second = await askCanonicalTimeline({
      repo, at: NOW,
      args: { limit: 1, snapshotAt: first.snapshotAt, ...first.nextRowCursor! },
    })
    expect(second.rows.map((row) => row.id)).toEqual(['rec_2'])
    const third = await askCanonicalTimeline({
      repo, at: NOW,
      args: { limit: 1, snapshotAt: first.snapshotAt, ...second.nextRowCursor! },
    })
    expect(third.rows.map((row) => row.id)).toEqual(['rec_1'])
    expect(third.nextRowCursor).toBeNull()
  })

  it('keeps tenant and source scope, all unknown provider data unverified', async () => {
    const result = await askCanonicalTimeline({
      repo: repoFor({ connections: [
        source('source_a'), source('source_foreign', 'ws_foreign'),
        source('source_disabled', 'ws_self', 'disconnected'),
      ] }),
      at: NOW, args: { connectionId: 'source_foreign' },
    })
    expect(result.rows).toEqual([])
    expect(result.reason).toBe('SOURCE_NOT_FOUND_OR_DISCONNECTED')
    expect(result.sourceBatchCount).toBe(0)
    expect(result.sourceCompletenessVerified).toBe(false)
  })

  it('does not silently drop sources after the first 50', async () => {
    const connections = Array.from({ length: 51 }, (_, i) =>
      source('source_' + String(i).padStart(3, '0')))
    const first = await askCanonicalTimeline({
      repo: repoFor({ connections, rows: [] }), at: NOW, args: {},
    })
    expect(first.sourceBatchCount).toBe(50)
    expect(first.sourceBatchTruncated).toBe(true)
    expect(first.nextSourceAfter).toBe('source_049')
    const second = await askCanonicalTimeline({
      repo: repoFor({ connections, rows: [] }), at: NOW,
      args: { after: first.nextSourceAfter! },
    })
    expect(second.sourceBatchCount).toBe(1)
    expect(second.nextSourceAfter).toBeNull()
    expect(second.sourceBatchTruncated).toBe(false)
  })

  it('fails closed on stale or future snapshots before reading any private source', async () => {
    let reads = 0
    const repo = repoFor({ listCalled: () => { reads++ } })
    await expect(askCanonicalTimeline({
      repo, at: NOW, args: { snapshotAt: '2026-11-08T10:00:00.000Z' },
    })).rejects.toThrow('ASK_TIMELINE_SNAPSHOT_EXPIRED')
    await expect(askCanonicalTimeline({
      repo, at: NOW, args: { snapshotAt: '2026-11-09T12:05:00.000Z' },
    })).rejects.toThrow('ASK_TIMELINE_SNAPSHOT_EXPIRED')
    expect(reads).toBe(0)
  })

  it('projects only the fixed safe fields even if an adapter injects credentials and PII', async () => {
    const extraRow = {
      ...evidence('rec_1', '2026-11-08T09:00:00.000Z'),
      identifiers: [{ value: 'PRIVATE_EMAIL@example.test' }],
      providerCredential: 'SECRET_TOKEN',
      attributes: { displayLabel: 'PRIVATE_CUSTOMER_NAME' },
      relations: { customer: { providerEntityId: 'PRIVATE_PERSON_ID' } },
    }
    const result = await askCanonicalTimeline({
      repo: repoFor({ rows: [extraRow] }), at: NOW, args: {},
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toMatch(/PRIVATE|providerCredential|identifiers|attributes|relations/)
    expect(result.rows[0]).toEqual(evidence('rec_1', '2026-11-08T09:00:00.000Z'))
  })

  it('rejects cross-tenant or out-of-order rows from a compromised repository', async () => {
    const repo = repoFor()
    repo.listCanonicalTimeline = async () => ({
      rows: [{ ...evidence('rec_1', '2026-11-08T09:00:00.000Z'),
        connectionId: 'foreign_source' }],
      hasMore: false,
    })
    await expect(askCanonicalTimeline({
      repo, at: NOW, args: {},
    })).rejects.toThrow('ASK_TIMELINE_STORE_SCOPE_VIOLATION')
  })
})
