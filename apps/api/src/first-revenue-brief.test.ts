import type { AuditEntry, CanonicalRecord, Connection, SyncJob } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import {
  ensureFirstRevenueBriefLifecycle,
  markFirstRevenueBriefViewed,
  type FirstRevenueBriefRepository,
} from './first-revenue-brief'

const NOW = new Date('2026-10-19T20:00:00.000Z')

function businessConnection(
  status: Connection['health']['status'] = 'healthy',
  id = 'conn_crm',
): Connection {
  return {
    id,
    workspaceId: 'ws_first_brief',
    kind: 'business',
    position: 1,
    providerKey: 'provider-test',
    providerVersion: '1',
    displayName: 'CRM',
    accountDescriptor: 'Test CRM',
    category: 'crm',
    capabilities: {},
    health: { status, errorCount: 0 },
    createdAt: '2026-10-19T19:00:00.000Z',
  } as Connection
}

function syncJob(state: SyncJob['state'], connectionId = 'conn_crm'): SyncJob {
  return {
    id: `job_${state}`,
    workspaceId: 'ws_first_brief',
    connectionId,
    kind: 'initial',
    state,
    cursor: null,
    recordsFetched: state === 'succeeded' || state === 'partial' ? 10 : 0,
    recordsNormalized: state === 'succeeded' || state === 'partial' ? 10 : 0,
    duplicates: 0,
    warnings: [],
    retryCount: 0,
    nextRetryAt: null,
    leaseExpiresAt: null,
    leaseOwner: null,
    startedAt: '2026-10-19T19:30:00.000Z',
    finishedAt: state === 'succeeded' || state === 'partial' ? '2026-10-19T19:35:00.000Z' : null,
    durationMs: state === 'succeeded' || state === 'partial' ? 300_000 : null,
    errorCode: null,
  }
}

function canonicalRecord(connectionId = 'conn_crm'): CanonicalRecord {
  return {
    id: 'record_1',
    workspaceId: 'ws_first_brief',
    connectionId,
    canonicalType: 'lead',
    source: { providerEntityType: 'lead', providerEntityId: '1' },
    mappingVersion: 1,
    attributes: {},
    relations: {},
    identifiers: [],
    crossReferences: [],
    presentFields: [],
    occurredAt: '2026-10-19T19:32:00.000Z',
    updatedAt: '2026-10-19T19:32:00.000Z',
    deleted: false,
    provenance: { provider: 'provider-test', connectorVersion: '1' },
  } as CanonicalRecord
}

class Repo implements FirstRevenueBriefRepository {
  readonly workspaceId = 'ws_first_brief'
  connections: Connection[] = []
  jobs: SyncJob[] = []
  records: CanonicalRecord[] = []
  audit: AuditEntry[] = []

  async listConnections() {
    return structuredClone(this.connections)
  }

  async listSyncJobs() {
    return structuredClone(this.jobs)
  }

  async listRecords() {
    return structuredClone(this.records)
  }

  async appendAudit(entry: Omit<AuditEntry, 'workspaceId'>) {
    this.audit.push({ ...structuredClone(entry), workspaceId: this.workspaceId })
  }

  async listAudit() {
    return structuredClone(this.audit)
  }
}

describe('First Revenue Brief lifecycle', () => {
  it('stays NOT_READY until a business source exists', async () => {
    const repo = new Repo()

    expect(await ensureFirstRevenueBriefLifecycle({ repo, at: NOW })).toEqual({
      state: 'NOT_READY',
      eligibleAt: null,
      generatedAt: null,
      firstViewedAt: null,
    })
    expect(repo.audit).toHaveLength(0)
  })

  it('reports SYNCING while the first business source has pending sync work', async () => {
    const repo = new Repo()
    repo.connections = [businessConnection('syncing')]
    repo.jobs = [syncJob('running')]

    expect((await ensureFirstRevenueBriefLifecycle({ repo, at: NOW })).state).toBe('SYNCING')
    expect(repo.audit).toHaveLength(0)
  })

  it('persists READY only after completed sync and canonical data, once', async () => {
    const repo = new Repo()
    repo.connections = [businessConnection()]
    repo.jobs = [syncJob('succeeded')]
    repo.records = [canonicalRecord()]

    const first = await ensureFirstRevenueBriefLifecycle({ repo, at: NOW })
    const second = await ensureFirstRevenueBriefLifecycle({
      repo,
      at: new Date('2026-10-19T21:00:00.000Z'),
    })

    expect(first).toEqual({
      state: 'READY',
      eligibleAt: NOW.toISOString(),
      generatedAt: NOW.toISOString(),
      firstViewedAt: null,
    })
    expect(second).toEqual(first)
    expect(
      repo.audit.filter((entry) => entry.action === 'first_revenue_brief_generated'),
    ).toHaveLength(1)
    expect(
      repo.audit.filter(
        (entry) =>
          entry.action === 'value_event_recorded' && entry.details['kind'] === 'FIRST_VALID_SYNC',
      ),
    ).toHaveLength(1)
  })

  it('records the first view idempotently and never advances an unready brief', async () => {
    const unready = new Repo()
    expect(
      (await markFirstRevenueBriefViewed({ repo: unready, actorId: 'user_1', at: NOW })).state,
    ).toBe('NOT_READY')
    expect(unready.audit).toHaveLength(0)

    const repo = new Repo()
    repo.connections = [businessConnection()]
    repo.jobs = [syncJob('partial')]
    repo.records = [canonicalRecord()]

    await ensureFirstRevenueBriefLifecycle({ repo, at: NOW })
    const viewedAt = new Date('2026-10-19T20:05:00.000Z')
    const firstView = await markFirstRevenueBriefViewed({ repo, actorId: 'user_1', at: viewedAt })
    const secondView = await markFirstRevenueBriefViewed({
      repo,
      actorId: 'user_1',
      at: new Date('2026-10-19T20:10:00.000Z'),
    })

    expect(firstView.state).toBe('VIEWED')
    expect(firstView.firstViewedAt).toBe(viewedAt.toISOString())
    expect(secondView).toEqual(firstView)
    expect(
      repo.audit.filter((entry) => entry.action === 'first_revenue_brief_viewed'),
    ).toHaveLength(1)
  })

  it('ignores disconnected or auxiliary sources even when they contain records', async () => {
    const repo = new Repo()
    const auxiliary = {
      ...businessConnection('healthy', 'conn_aux'),
      kind: 'auxiliary',
    } as Connection
    repo.connections = [businessConnection('disconnected'), auxiliary]
    repo.jobs = [syncJob('succeeded'), syncJob('succeeded', 'conn_aux')]
    repo.records = [canonicalRecord(), canonicalRecord('conn_aux')]

    expect((await ensureFirstRevenueBriefLifecycle({ repo, at: NOW })).state).toBe('NOT_READY')
    expect(repo.audit).toHaveLength(0)
  })
})
