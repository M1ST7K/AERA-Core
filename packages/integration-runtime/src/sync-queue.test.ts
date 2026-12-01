import {
  ConnectorError,
  createRawEnvelope,
  type ConnectorDefinition,
  type SyncBatch,
} from '@aera/connector-sdk'
import { createPgliteDb, DrizzleTenantStore } from '@aera/db'
import type { ErrorCode, SyncJob } from '@aera/domain'
import {
  ActiveSyncJobExistsError,
  CREDENTIAL_CONFIRM_DELAY_MS,
  enqueueSyncJob,
  leaseHeartbeatMs,
  MemoryTenantStore,
  runSync,
  SyncLeaseLostError,
  type SyncPolicy,
  type TenantStore,
  type WorkspaceRepository,
} from '@aera/ingestion'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEMO_CONNECTIONS, DEMO_WORKSPACE_ID, provisionDemoWorkspace } from './demo'
import { runDueSyncJobs } from './jobs'
import { IntegrationRuntime } from './runtime'

const T0 = Date.parse('2026-09-20T12:00:00.000Z')
const LEASE_MS = 60_000
const BACKOFF_MS = 1_000
const CRM = DEMO_CONNECTIONS.crm
/** Each test builds a fresh database and provisions the demo workspace. */
const TIMEOUT = 60_000

const POLICY: SyncPolicy = {
  maxAttempts: 3,
  leaseMs: LEASE_MS,
  backoff: { baseMs: BACKOFF_MS, maxMs: BACKOFF_MS, random: () => 1 },
}

type Step = (cursor: string | null) => Promise<SyncBatch> | SyncBatch

type Harness = {
  runtime: IntegrationRuntime
  repo: WorkspaceRepository
  clock: { t: number }
  now: () => Date
  calls: () => number
  /** Replaces the CRM connector's incremental sync with scripted pages or failures. */
  script: (step: Step) => void
  enqueue: (id: string) => Promise<{ job: SyncJob; created: boolean }>
  tick: (workerId?: string) => Promise<number>
  job: (id: string) => Promise<SyncJob | undefined>
  close: () => Promise<void>
}

const STORES: ReadonlyArray<
  [string, () => Promise<{ store: TenantStore; close: () => Promise<void> }>]
> = [
  [
    'PostgreSQL (PGlite)',
    async () => {
      const pg = await createPgliteDb()
      return { store: new DrizzleTenantStore(pg.db), close: pg.close }
    },
  ],
  ['memory', async () => ({ store: new MemoryTenantStore(), close: async () => {} })],
]

async function harness(
  makeStore: () => Promise<{ store: TenantStore; close: () => Promise<void> }>,
): Promise<Harness> {
  const { store, close } = await makeStore()
  const clock = { t: T0 }
  const now = () => new Date(clock.t)
  const runtime = new IntegrationRuntime({ store, now, syncPolicy: POLICY })
  await provisionDemoWorkspace(runtime, { now: now() })
  const repo = await store.forWorkspace(DEMO_WORKSPACE_ID)
  const base = runtime.connectorFor((await repo.getConnection(CRM))!)
  let calls = 0
  return {
    runtime,
    repo,
    clock,
    now,
    calls: () => calls,
    script: (step) => {
      const connector: ConnectorDefinition = {
        ...base,
        runIncrementalSync: async (_ctx, cursor) => {
          calls += 1
          return step(cursor)
        },
      }
      runtime.bindConnector(CRM, connector)
    },
    enqueue: (id) =>
      enqueueSyncJob(repo, {
        id,
        connectionId: CRM,
        kind: 'incremental',
        at: now().toISOString(),
      }),
    tick: (workerId = 'w1') => runDueSyncJobs(runtime, repo, { limit: 10, now, workerId }),
    job: (id) => repo.getSyncJob(id),
    close,
  }
}

const page = (nextCursor: string, hasMore = false): SyncBatch => ({
  events: [],
  nextCursor,
  hasMore,
})

const activeFor = async (repo: WorkspaceRepository, connectionId: string) =>
  (await repo.listSyncJobs(connectionId)).filter((j) =>
    ['queued', 'running', 'rate_limited'].includes(j.state),
  )

describe.each(STORES)('durable sync reliability: %s', (_, makeStore) => {
  const withHarness = (fn: (h: Harness) => Promise<void>) => async () => {
    const h = await harness(makeStore)
    try {
      await fn(h)
    } finally {
      await h.close()
    }
  }

  it(
    'never checkpoints a REST page with dropped external IDs despite HTTP 200',
    withHarness(async (h) => {
      const original = await h.repo.getCursor(CRM, 'incremental')
      const event = {
        providerEntityType: 'contact',
        providerEntityId: 'identified-customer',
        eventType: 'snapshot' as const,
        occurredAt: h.now().toISOString(),
        payload: { label: 'Identified customer' },
      }
      h.script(() => ({
        events: [event],
        nextCursor: 'unsafe-after-dropped-record',
        hasMore: false,
        warnings: ['RECORD_WITHOUT_EXTERNAL_ID'],
      }))
      await h.enqueue('invalid-external-id')
      expect(await h.tick()).toBe(1)
      expect(await h.job('invalid-external-id')).toMatchObject({
        state: 'partial',
        errorCode: 'PROVIDER_SCHEMA_CHANGED',
        recordsFetched: 1,
      })
      expect(await h.repo.getCursor(CRM, 'incremental')).toBe(original)
      expect((await h.repo.getConnection(CRM))?.health).toMatchObject({
        status: 'degraded',
        lastErrorCode: 'PROVIDER_SCHEMA_CHANGED',
      })
      expect(
        (await h.repo.listDataQualityIssues()).some(
          (issue) => issue.connectionId === CRM && issue.code === 'PROVIDER_SCHEMA_CHANGED',
        ),
      ).toBe(true)
      // Once the upstream ID mapping is repaired, the same previously processed
      // row deduplicates; no duplicate customer and no lost page checkpoint.
      h.script(() => ({
        events: [event],
        nextCursor: 'safe-after-repaired-id',
        hasMore: false,
      }))
      await h.enqueue('repaired-external-id')
      expect(await h.tick()).toBe(1)
      expect(await h.job('repaired-external-id')).toMatchObject({
        state: 'succeeded',
        duplicates: 1,
        errorCode: null,
      })
      expect(await h.repo.getCursor(CRM, 'incremental')).toBe('safe-after-repaired-id')
      expect((await h.repo.getConnection(CRM))?.health.status).toBe('healthy')
      expect(
        (await h.repo.listDataQualityIssues()).some(
          (issue) => issue.connectionId === CRM && issue.code === 'PROVIDER_SCHEMA_CHANGED',
        ),
      ).toBe(false)
    }),
    TIMEOUT,
  )

  it(
    'preserves a bounded scan cursor and degraded health until all remaining pages finish',
    withHarness(async (h) => {
      const startingCursor = await h.repo.getCursor(CRM, 'incremental')
      h.script((cursor) =>
        cursor === startingCursor ? page('resume-from-page-2', true) : page('fully-read', false),
      )
      const source = await h.repo.getConnection(CRM)
      if (!source) throw new Error('No fixture connection')
      const credentials = await h.runtime.vault.get(h.repo, {
        workspaceId: DEMO_WORKSPACE_ID,
        connectionId: CRM,
      })
      let jobSequence = 0
      const syncDeps = {
        repo: h.repo,
        connector: h.runtime.connectorFor(source),
        credentials,
        now: h.now,
        newId: () => `qa-sync-${++jobSequence}`,
        logger: { info() {}, warn() {}, error() {} },
        policy: POLICY,
        maxPages: 1,
      }
      const first = await runSync(syncDeps, CRM, 'incremental')
      expect(first.job.state).toBe('partial')
      expect(first.job.errorCode).toBe('SYNC_SCAN_INCOMPLETE')
      expect(first.job.warnings).toContain('SYNC_SCAN_INCOMPLETE')
      expect(await h.repo.getCursor(CRM, 'incremental')).toBe('resume-from-page-2')
      expect((await h.repo.getConnection(CRM))?.health).toMatchObject({
        status: 'degraded',
        lastErrorCode: 'SYNC_SCAN_INCOMPLETE',
      })

      const second = await runSync(syncDeps, CRM, 'incremental')
      expect(second.job.state).toBe('succeeded')
      expect(await h.repo.getCursor(CRM, 'incremental')).toBe('fully-read')
      const healed = (await h.repo.getConnection(CRM))?.health
      expect(healed?.status).toBe('healthy')
      expect(healed?.lastErrorCode).toBeUndefined()
      expect(healed?.errorCount).toBe(0)
    }),
    TIMEOUT,
  )

  it(
    'runs post-sync enrichment only after a fully completed scan',
    withHarness(async (h) => {
      const initial = await h.repo.getCursor(CRM, 'incremental')
      h.script((cursor) =>
        cursor === initial ? page('after-first-page', true) : page('complete', false),
      )
      const source = await h.repo.getConnection(CRM)
      if (!source) throw new Error('No fixture connection')
      const credentials = await h.runtime.vault.get(h.repo, {
        workspaceId: DEMO_WORKSPACE_ID,
        connectionId: CRM,
      })
      const enrichment = vi.fn(async () => {})
      let sequence = 0
      const syncDeps = {
        repo: h.repo,
        connector: h.runtime.connectorFor(source),
        credentials,
        now: h.now,
        newId: () => `qa-enrichment-${++sequence}`,
        logger: { info() {}, warn() {}, error() {} },
        policy: POLICY,
        maxPages: 1,
        afterSuccessfulSync: enrichment,
      }
      const partial = await runSync(syncDeps, CRM, 'incremental')
      expect(partial.job.state).toBe('partial')
      expect(enrichment).not.toHaveBeenCalled()
      expect(await h.repo.getCursor(CRM, 'incremental')).toBe('after-first-page')

      const complete = await runSync(syncDeps, CRM, 'incremental')
      expect(complete.job.state).toBe('succeeded')
      expect(enrichment).toHaveBeenCalledTimes(1)
      expect(enrichment).toHaveBeenCalledWith(
        expect.objectContaining({ job: expect.objectContaining({ state: 'succeeded' }) }),
      )
    }),
    TIMEOUT,
  )

  it(
    'atomically claims only identical failed snapshots and does not replay processed or dead letters',
    withHarness(async (h) => {
      const at = h.now().toISOString()
      const raw = createRawEnvelope({
        id: 'raw_claim_test',
        workspaceId: DEMO_WORKSPACE_ID,
        connectionId: CRM,
        providerKey: 'mock-crm',
        providerVersion: '1',
        connectorVersion: '1.0.0',
        mappingVersion: null,
        receivedAt: at,
        event: {
          providerEntityType: 'contact',
          providerEntityId: 'claim-example',
          eventType: 'snapshot',
          occurredAt: at,
          payload: { label: 'safe-fixture' },
        },
      })
      await h.repo.saveRawEnvelope({
        ...raw,
        processingStatus: 'failed',
        processingAttempts: 1,
        lastError: 'SyntheticError',
      })
      expect(await h.repo.hasUnprocessedRawEnvelopes(CRM, null)).toBe(true)
      const first = await h.repo.claimFailedRawEnvelope(
        raw.deduplicationKey,
        at,
        3,
        raw.payloadHash,
      )
      expect(first).toMatchObject({
        id: raw.id,
        processingStatus: 'pending',
        processingAttempts: 1,
      })
      // A second worker cannot claim an in-progress row; wrong payload hashes cannot
      // take over even after a crashed claim becomes stale.
      expect(
        await h.repo.claimFailedRawEnvelope(raw.deduplicationKey, at, 3, raw.payloadHash),
      ).toBeUndefined()
      const recoveredAt = new Date(h.clock.t + 31 * 60_000).toISOString()
      expect(
        await h.repo.claimFailedRawEnvelope(raw.deduplicationKey, recoveredAt, 3, 'a'.repeat(64)),
      ).toBeUndefined()
      const reclaimed = await h.repo.claimFailedRawEnvelope(
        raw.deduplicationKey,
        recoveredAt,
        3,
        raw.payloadHash,
      )
      expect(reclaimed?.processingStatus).toBe('pending')
      expect(reclaimed?.processingAttempts).toBe(1)
      await h.repo.saveRawEnvelope({
        ...reclaimed!,
        processingStatus: 'processed',
        processingAttempts: 2,
        processedAt: recoveredAt,
        lastError: null,
      })
      expect(await h.repo.hasUnprocessedRawEnvelopes(CRM, null)).toBe(false)
      expect(
        await h.repo.claimFailedRawEnvelope(
          raw.deduplicationKey,
          new Date(h.clock.t + 2 * 3_600_000).toISOString(),
          3,
          raw.payloadHash,
        ),
      ).toBeUndefined()
      await h.repo.saveRawEnvelope({
        ...reclaimed!,
        processingStatus: 'dead_lettered',
        processingAttempts: 3,
      })
      expect(await h.repo.hasUnprocessedRawEnvelopes(CRM, null)).toBe(true)
      expect(
        await h.repo.claimFailedRawEnvelope(
          raw.deduplicationKey,
          new Date(h.clock.t + 3 * 3_600_000).toISOString(),
          3,
          raw.payloadHash,
        ),
      ).toBeUndefined()
    }),
    TIMEOUT,
  )

  it(
    'does not report healthy when a fetched row cannot be normalized, and recovers after a clean scan',
    withHarness(async (h) => {
      // Exactly the same upstream snapshot must be recovered after the mapper is fixed.
      const startingCursor = await h.repo.getCursor(CRM, 'incremental')
      const event = {
        providerEntityType: 'contact',
        providerEntityId: 'recovered-contact-1',
        eventType: 'snapshot' as const,
        occurredAt: h.now().toISOString(),
        payload: { label: 'Recovered customer' },
      }
      h.script(() => ({
        events: [event],
        nextCursor: 'after-partial',
        hasMore: false,
      }))
      const connection = await h.repo.getConnection(CRM)
      if (!connection) throw new Error('No fixture connection')
      const scripted = h.runtime.connectorFor(connection)
      h.runtime.bindConnector(CRM, {
        ...scripted,
        normalize: async () => {
          throw new Error('synthetic malformed row')
        },
      })
      await h.enqueue('partial-row')
      expect(await h.tick()).toBe(1)
      expect(await h.job('partial-row')).toMatchObject({
        state: 'partial',
        errorCode: 'NORMALIZATION_FAILED',
        recordsFetched: 1,
        recordsNormalized: 0,
      })
      expect((await h.repo.getConnection(CRM))?.health).toMatchObject({
        status: 'degraded',
        lastErrorCode: 'NORMALIZATION_FAILED',
        errorCount: 1,
        lastApiSuccessAt: h.now().toISOString(),
      })
      // A bad page is never checkpointed beyond the failed record.
      expect(await h.repo.getCursor(CRM, 'incremental')).toBe(startingCursor)
      expect(
        (await h.repo.listDataQualityIssues()).some(
          (issue) => issue.connectionId === CRM && issue.code === 'NORMALIZATION_FAILED',
        ),
      ).toBe(true)

      // The next HTTP-success scan may contain no rows. It must NOT erase a
      // previously failed raw envelope or turn the source healthy.
      h.script(() => page('empty-but-still-broken'))
      await h.enqueue('empty-after-partial')
      expect(await h.tick()).toBe(1)
      expect(await h.job('empty-after-partial')).toMatchObject({
        state: 'partial',
        errorCode: 'NORMALIZATION_FAILED',
      })
      expect((await h.repo.getConnection(CRM))?.health).toMatchObject({
        status: 'degraded',
        lastErrorCode: 'NORMALIZATION_FAILED',
      })

      // Re-read the previously failed snapshot with a working normalizer. The atomic
      // retry claim, not a mapping-version bump, must allow this to be ingested.
      h.script(() => ({
        events: [event],
        nextCursor: 'after-recovery',
        hasMore: false,
      }))
      await h.enqueue('clean-after-partial')
      expect(await h.tick()).toBe(1)
      expect(await h.job('clean-after-partial')).toMatchObject({
        state: 'succeeded',
        recordsNormalized: 1,
      })
      expect(
        (await h.repo.listRecords()).some(
          (record) =>
            record.connectionId === CRM &&
            record.source.providerEntityId === 'recovered-contact-1' &&
            record.attributes.displayLabel === 'Recovered customer',
        ),
      ).toBe(true)
      expect(
        (await h.repo.listDataQualityIssues()).some(
          (issue) => issue.connectionId === CRM && issue.code === 'NORMALIZATION_FAILED',
        ),
      ).toBe(false)
      const health = (await h.repo.getConnection(CRM))?.health
      expect(health?.status).toBe('healthy')
      expect(health?.errorCount).toBe(0)
      expect(health?.lastErrorCode).toBeUndefined()
    }),
    TIMEOUT,
  )

  it(
    'replays a mixed page without duplicating good rows or skipping the corrected failed row',
    withHarness(async (h) => {
      const at = h.now().toISOString()
      const startingCursor = await h.repo.getCursor(CRM, 'incremental')
      const events = [
        {
          providerEntityType: 'contact',
          providerEntityId: 'good-contact',
          eventType: 'snapshot' as const,
          occurredAt: at,
          payload: { label: 'Good contact' },
        },
        {
          providerEntityType: 'contact',
          providerEntityId: 'failed-contact',
          eventType: 'snapshot' as const,
          occurredAt: at,
          payload: { label: 'Recovered contact' },
        },
      ]
      h.script(() => ({ events, nextCursor: 'page-complete', hasMore: false }))
      const source = await h.repo.getConnection(CRM)
      if (!source) throw new Error('No CRM fixture')
      const original = h.runtime.connectorFor(source)
      h.runtime.bindConnector(CRM, {
        ...original,
        normalize: async (input) => {
          if (input.envelope.providerEntityId === 'failed-contact')
            throw new Error('synthetic parser failure')
          return original.normalize(input)
        },
      })
      await h.enqueue('mixed-first')
      expect(await h.tick()).toBe(1)
      expect(await h.job('mixed-first')).toMatchObject({
        state: 'partial',
        errorCode: 'NORMALIZATION_FAILED',
        recordsFetched: 2,
        recordsNormalized: 1,
      })
      expect(await h.repo.getCursor(CRM, 'incremental')).toBe(startingCursor)
      expect((await h.repo.getConnection(CRM))?.health.status).toBe('degraded')

      h.script(() => ({ events, nextCursor: 'page-complete', hasMore: false }))
      await h.enqueue('mixed-recovery')
      expect(await h.tick()).toBe(1)
      expect(await h.job('mixed-recovery')).toMatchObject({
        state: 'succeeded',
        recordsFetched: 2,
        recordsNormalized: 1,
        duplicates: 1,
      })
      expect(await h.repo.getCursor(CRM, 'incremental')).toBe('page-complete')
      const stored = (await h.repo.listRecords()).filter(
        (record) =>
          record.connectionId === CRM &&
          ['good-contact', 'failed-contact'].includes(record.source.providerEntityId),
      )
      expect(stored).toHaveLength(2)
      expect((await h.repo.getConnection(CRM))?.health.status).toBe('healthy')
    }),
    TIMEOUT,
  )

  it(
    'marks the source degraded if a skippable provider category returns 403 despite HTTP success elsewhere',
    withHarness(async (h) => {
      h.script(() => ({
        events: [],
        nextCursor: 'after-denied',
        hasMore: false,
        unavailable: [
          {
            providerEntityType: 'private_records',
            canonicalType: 'customer',
            reason: 'access_denied',
          },
        ],
      }))
      await h.enqueue('partial-rights')
      expect(await h.tick()).toBe(1)
      expect(await h.job('partial-rights')).toMatchObject({
        state: 'partial',
        errorCode: 'RESOURCE_ACCESS_DENIED',
      })
      const health = (await h.repo.getConnection(CRM))?.health
      expect(health).toMatchObject({
        status: 'degraded',
        lastErrorCode: 'RESOURCE_ACCESS_DENIED',
        errorCount: 1,
        lastApiSuccessAt: h.now().toISOString(),
      })
      expect(
        (await h.repo.listDataQualityIssues()).some(
          (issue) => issue.connectionId === CRM && issue.code === 'RESOURCE_UNAVAILABLE',
        ),
      ).toBe(true)
    }),
    TIMEOUT,
  )

  it(
    'retries a transient provider failure with backoff, then dead-letters it',
    withHarness(async (h) => {
      h.script(() => {
        throw new ConnectorError('PROVIDER_UNAVAILABLE', 'Upstream 503')
      })
      await h.enqueue('transient')

      expect(await h.tick()).toBe(1)
      expect(await h.job('transient')).toMatchObject({
        state: 'queued',
        retryCount: 1,
        errorCode: 'PROVIDER_UNAVAILABLE',
        nextRetryAt: new Date(T0 + BACKOFF_MS).toISOString(),
        leaseOwner: null,
        leaseExpiresAt: null,
      })
      expect((await h.repo.getConnection(CRM))?.health.status).toBe('degraded')
      // Not due before its backoff has elapsed.
      expect(await h.tick()).toBe(0)

      h.clock.t += BACKOFF_MS
      expect(await h.tick()).toBe(1)
      expect(await h.job('transient')).toMatchObject({ state: 'queued', retryCount: 2 })

      h.clock.t += BACKOFF_MS
      expect(await h.tick()).toBe(1)
      expect(await h.job('transient')).toMatchObject({
        state: 'dead_lettered',
        retryCount: 2,
        errorCode: 'PROVIDER_UNAVAILABLE',
        nextRetryAt: null,
        leaseOwner: null,
      })
      expect(h.calls()).toBe(POLICY.maxAttempts)

      h.clock.t += 3_600_000
      expect(await h.tick()).toBe(0)
      expect(h.calls()).toBe(POLICY.maxAttempts)
      // A dead-lettered job is not active, so it does not block new sync work.
      expect((await h.enqueue('after_dead_letter')).created).toBe(true)
    }),
    TIMEOUT,
  )

  it(
    'retries an unexpected error and a later attempt recovers',
    withHarness(async (h) => {
      let fail = true
      h.script(() => {
        if (fail) {
          fail = false
          throw new TypeError('fetch failed')
        }
        return page('cursor-after-recovery')
      })
      await h.enqueue('recovers')
      await h.tick()
      expect(await h.job('recovers')).toMatchObject({
        state: 'queued',
        retryCount: 1,
        errorCode: 'SYNC_FAILED',
      })
      h.clock.t += BACKOFF_MS
      await h.tick()
      expect(await h.job('recovers')).toMatchObject({
        state: 'succeeded',
        retryCount: 1,
        errorCode: null,
        nextRetryAt: null,
        leaseOwner: null,
      })
      expect(await h.repo.getCursor(CRM, 'incremental')).toBe('cursor-after-recovery')
      expect((await h.repo.getConnection(CRM))?.health.status).toBe('healthy')
    }),
    TIMEOUT,
  )

  it.each<[ErrorCode, SyncJob['state'], number]>([
    ['AUTH_EXPIRED', 'auth_required', 2],
    ['AUTH_REVOKED', 'auth_required', 2],
    ['AUTH_INVALID', 'auth_required', 2],
    ['MAPPING_REQUIRED', 'mapping_required', 1],
  ])(
    '%s needs a person and is not retried once confirmed',
    (code, state, attempts) =>
      withHarness(async (h) => {
        h.script(() => {
          throw new ConnectorError(code, 'needs a person')
        })
        await h.enqueue('human')
        await h.tick()
        if (attempts === 2) {
          // One refusal is re-checked before anyone is asked to reconnect.
          expect(await h.job('human')).toMatchObject({ state: 'queued', retryCount: 1 })
          expect((await h.repo.getConnection(CRM))?.health.status).toBe('degraded')
          h.clock.t += CREDENTIAL_CONFIRM_DELAY_MS
          await h.tick()
        }
        expect(await h.job('human')).toMatchObject({
          state,
          errorCode: code,
          retryCount: attempts - 1,
          nextRetryAt: null,
          leaseOwner: null,
        })
        expect((await h.repo.getConnection(CRM))?.health.status).toBe('action_required')
        h.clock.t += 24 * 3_600_000
        expect(await h.tick()).toBe(0)
        expect(h.calls()).toBe(attempts)
      })(),
    TIMEOUT,
  )

  it(
    'heals by itself when a provider refuses valid credentials once',
    withHarness(async (h) => {
      let refuse = true
      h.script(() => {
        if (refuse) {
          refuse = false
          throw new ConnectorError('AUTH_INVALID', 'provider incident')
        }
        return page('after-incident')
      })
      await h.enqueue('blip')
      await h.tick()
      h.clock.t += CREDENTIAL_CONFIRM_DELAY_MS
      await h.tick()
      expect(await h.job('blip')).toMatchObject({ state: 'succeeded' })
      expect((await h.repo.getConnection(CRM))?.health).toMatchObject({
        status: 'healthy',
        errorCount: 0,
      })
    }),
    TIMEOUT,
  )

  it(
    'waits out rate limits without using up retry attempts',
    withHarness(async (h) => {
      let limited = POLICY.maxAttempts + 2
      h.script(() => {
        if (limited > 0) {
          limited -= 1
          throw new ConnectorError('RATE_LIMITED', 'Too many requests', { retryAfterSeconds: 5 })
        }
        return page('after-rate-limit')
      })
      await h.enqueue('throttled')
      for (let i = 0; i < POLICY.maxAttempts + 2; i += 1) {
        expect(await h.tick()).toBe(1)
        expect(await h.job('throttled')).toMatchObject({
          state: 'rate_limited',
          retryCount: 0,
          nextRetryAt: new Date(h.clock.t + 5_000).toISOString(),
        })
        expect(await h.tick()).toBe(0)
        h.clock.t += 5_000
      }
      await h.tick()
      expect(await h.job('throttled')).toMatchObject({ state: 'succeeded', retryCount: 0 })
    }),
    TIMEOUT,
  )

  it(
    'a worker that crashes after claiming does not leave the job running forever',
    withHarness(async (h) => {
      h.script(() => page('done'))
      await h.enqueue('orphan')
      const at = h.now()
      const [claimed] = await h.repo.claimSyncJobs({
        limit: 1,
        at: at.toISOString(),
        leaseUntil: new Date(at.getTime() + LEASE_MS).toISOString(),
        leaseOwner: 'crashed-worker',
      })
      expect(claimed).toMatchObject({ id: 'orphan', state: 'running' })
      // The crashed worker never finishes. Its lease is persisted, so a restarted or second
      // worker leaves the job alone until the lease expires.
      h.clock.t += LEASE_MS - 1
      expect(await h.tick('w2')).toBe(0)
      expect(await h.job('orphan')).toMatchObject({
        state: 'running',
        leaseOwner: 'crashed-worker',
      })

      h.clock.t += 1
      expect(await h.tick('w2')).toBe(1)
      expect(await h.job('orphan')).toMatchObject({
        state: 'succeeded',
        retryCount: 1,
        leaseOwner: null,
        leaseExpiresAt: null,
      })
      // If the "crashed" worker comes back, its fencing token is worthless.
      expect(
        await h.repo.renewSyncJobLease('orphan', 'crashed-worker', h.now().toISOString()),
      ).toBe(false)
      expect(
        await h.repo.updateLeasedSyncJob({ ...claimed!, state: 'failed' }, 'crashed-worker'),
      ).toBe(false)
      expect((await h.job('orphan'))?.state).toBe('succeeded')
    }),
    TIMEOUT,
  )

  it(
    'fences a stale claimant: A claims, lease expires, B reclaims; A cannot renew or write, B completes',
    withHarness(async (h) => {
      h.script(() => page('written-by-b'))
      await h.repo.setCursor(CRM, 'incremental', 'before')
      await h.enqueue('fenced')
      const claimAs = async (leaseOwner: string) => {
        const at = h.now()
        const [claimed] = await h.repo.claimSyncJobs({
          limit: 1,
          at: at.toISOString(),
          leaseUntil: new Date(at.getTime() + LEASE_MS).toISOString(),
          leaseOwner,
        })
        return claimed!
      }

      const jobA = await claimAs('worker-a')
      expect(jobA).toMatchObject({ id: 'fenced', leaseOwner: 'worker-a', retryCount: 0 })
      h.clock.t += LEASE_MS
      const jobB = await claimAs('worker-b')
      expect(jobB).toMatchObject({ id: 'fenced', leaseOwner: 'worker-b', retryCount: 1 })
      const authoritative = await h.job('fenced')

      // A's heartbeat is rejected and leaves B's lease untouched.
      const later = new Date(h.clock.t + 10 * LEASE_MS).toISOString()
      expect(await h.repo.renewSyncJobLease('fenced', 'worker-a', later)).toBe(false)

      // A's terminal, retry and dead-letter writes are all rejected.
      const done = { finishedAt: h.now().toISOString(), leaseOwner: null, leaseExpiresAt: null }
      for (const write of [
        { ...jobA, ...done, state: 'succeeded' as const },
        { ...jobA, ...done, state: 'queued' as const, retryCount: 1, nextRetryAt: later },
        { ...jobA, ...done, state: 'dead_lettered' as const, errorCode: 'PROVIDER_UNAVAILABLE' },
      ])
        expect(await h.repo.updateLeasedSyncJob(write, 'worker-a')).toBe(false)

      // Running A through the real sync path stops before touching the job or the cursor.
      await expect(h.runtime.sync(h.repo, CRM, 'incremental', jobA)).rejects.toBeInstanceOf(
        SyncLeaseLostError,
      )
      expect(h.calls()).toBe(0)
      expect(await h.job('fenced')).toEqual(authoritative)
      expect(await h.repo.getCursor(CRM, 'incremental')).toBe('before')

      // B, the current holder, completes normally.
      const { job } = await h.runtime.sync(h.repo, CRM, 'incremental', jobB)
      expect(job.state).toBe('succeeded')
      expect(await h.job('fenced')).toMatchObject({
        state: 'succeeded',
        retryCount: 1,
        leaseOwner: null,
        leaseExpiresAt: null,
      })
      expect(await h.repo.getCursor(CRM, 'incremental')).toBe('written-by-b')

      // A stays fenced after B has finished.
      expect(await h.repo.renewSyncJobLease('fenced', 'worker-a', later)).toBe(false)
      expect(
        await h.repo.updateLeasedSyncJob({ ...jobA, ...done, state: 'failed' }, 'worker-a'),
      ).toBe(false)
      expect((await h.job('fenced'))?.state).toBe('succeeded')
    }),
    TIMEOUT,
  )

  it(
    'a job whose holders keep dying is dead-lettered instead of reclaimed forever',
    withHarness(async (h) => {
      h.script(() => page('never'))
      await h.enqueue('poison')
      for (let i = 0; i < POLICY.maxAttempts; i += 1) {
        const at = h.now()
        const [claimed] = await h.repo.claimSyncJobs({
          limit: 1,
          at: at.toISOString(),
          leaseUntil: new Date(at.getTime() + LEASE_MS).toISOString(),
          leaseOwner: `crash-${i}`,
        })
        expect(claimed?.retryCount).toBe(i)
        h.clock.t += LEASE_MS
      }
      expect(await h.tick()).toBe(1)
      const dead = await h.job('poison')
      expect(dead).toMatchObject({
        state: 'dead_lettered',
        retryCount: POLICY.maxAttempts,
        leaseOwner: null,
      })
      expect(dead?.warnings).toContain('ABANDONED_BY_WORKER')
      expect(h.calls()).toBe(0)
    }),
    TIMEOUT,
  )

  it(
    'a long sync renews its lease after every page and is not reclaimed mid-run',
    withHarness(async (h) => {
      let stolen: SyncJob[] | undefined
      h.script(async () => {
        h.clock.t += LEASE_MS - 10_000
        if (h.calls() === 1) return page('p1', true)
        // Past the original lease, but within the lease renewed after page one.
        const at = h.now()
        stolen = await h.repo.claimSyncJobs({
          limit: 10,
          at: at.toISOString(),
          leaseUntil: new Date(at.getTime() + LEASE_MS).toISOString(),
          leaseOwner: 'w2',
        })
        return page('p2')
      })
      await h.enqueue('long')
      await h.tick()
      expect(h.calls()).toBe(2)
      expect(stolen).toEqual([])
      expect(await h.job('long')).toMatchObject({ state: 'succeeded', retryCount: 0 })
      expect(await h.repo.getCursor(CRM, 'incremental')).toBe('p2')
    }),
    TIMEOUT,
  )

  describe('periodic lease heartbeat', () => {
    const BEAT = leaseHeartbeatMs(LEASE_MS)
    afterEach(() => {
      vi.useRealTimers()
    })
    /** Advances wall clock and heartbeat timer together, then waits for the renewal to land. */
    const beat = async (h: Harness, id: string, expected: (t: number) => string | null) => {
      h.clock.t += BEAT
      await vi.advanceTimersByTimeAsync(BEAT)
      await vi.waitFor(async () =>
        expect((await h.job(id))?.leaseExpiresAt).toBe(expected(h.clock.t)),
      )
    }
    const claimAt = (h: Harness, leaseOwner: string) => {
      const at = h.now()
      return h.repo.claimSyncJobs({
        limit: 10,
        at: at.toISOString(),
        leaseUntil: new Date(at.getTime() + LEASE_MS).toISOString(),
        leaseOwner,
      })
    }

    it('fires well inside the lease, with a sane floor', () => {
      expect(BEAT).toBe(LEASE_MS / 3)
      expect(leaseHeartbeatMs(10 * 60_000)).toBe(200_000)
      expect(leaseHeartbeatMs(2_400)).toBe(1_000)
      expect(leaseHeartbeatMs(1_500)).toBe(750)
    })

    it(
      'keeps the lease of a live worker through one provider call longer than leaseMs',
      withHarness(async (h) => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
        let stolen: SyncJob[] | undefined
        h.script(async () => {
          // One provider call spanning 4 heartbeats (> leaseMs); the event loop stays alive.
          for (let i = 0; i < 4; i += 1)
            await beat(h, 'slow', (t) => new Date(t + LEASE_MS).toISOString())
          expect(h.clock.t - T0).toBeGreaterThan(LEASE_MS)
          stolen = await claimAt(h, 'w2')
          return page('slow-done')
        })
        await h.enqueue('slow')
        expect(await h.tick('w1')).toBe(1)
        expect(stolen).toEqual([])
        expect(h.calls()).toBe(1)
        expect(await h.job('slow')).toMatchObject({
          state: 'succeeded',
          retryCount: 0,
          leaseOwner: null,
          leaseExpiresAt: null,
        })
        expect(await h.repo.getCursor(CRM, 'incremental')).toBe('slow-done')
        expect(vi.getTimerCount()).toBe(0)
      }),
      TIMEOUT,
    )

    it(
      "a heartbeat after reclaim does not extend the new holder's lease and the run stops",
      withHarness(async (h) => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
        await h.repo.setCursor(CRM, 'incremental', 'before')
        const renew = vi.spyOn(h.repo, 'renewSyncJobLease')
        let newLease: string | null | undefined
        h.script(async () => {
          // w1 missed its beats (e.g. database unreachable); w2 reclaims after expiry.
          h.clock.t += LEASE_MS + 1
          const [reclaimed] = await claimAt(h, 'w2')
          newLease = reclaimed?.leaseExpiresAt
          h.clock.t += BEAT
          await vi.advanceTimersByTimeAsync(BEAT)
          await vi.waitFor(() => expect(renew).toHaveBeenCalledTimes(1))
          expect(await renew.mock.results[0]!.value).toBe(false)
          // Lost is sticky: the heartbeat stops instead of retrying.
          await vi.advanceTimersByTimeAsync(3 * BEAT)
          expect(renew).toHaveBeenCalledTimes(1)
          return page('stale-cursor')
        })
        await h.enqueue('reclaimed')
        await h.tick('w1')
        // The page boundary stopped on the heartbeat's verdict without another renewal.
        expect(renew).toHaveBeenCalledTimes(1)
        expect(renew.mock.calls[0]![1]).not.toBe('w2')
        expect(newLease).toBe(new Date(T0 + 2 * LEASE_MS + 1).toISOString())
        expect(await h.job('reclaimed')).toMatchObject({
          state: 'running',
          leaseOwner: 'w2',
          leaseExpiresAt: newLease,
          retryCount: 1,
        })
        expect(await h.repo.getCursor(CRM, 'incremental')).toBe('before')
        expect(vi.getTimerCount()).toBe(0)
      }),
      TIMEOUT,
    )

    it(
      'clears the heartbeat when the run fails',
      withHarness(async (h) => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
        h.script(() => {
          expect(vi.getTimerCount()).toBe(1)
          throw new ConnectorError('PROVIDER_UNAVAILABLE', 'Upstream 503')
        })
        await h.enqueue('failing')
        await h.tick()
        expect((await h.job('failing'))?.state).toBe('queued')
        expect(vi.getTimerCount()).toBe(0)
      }),
      TIMEOUT,
    )
  })

  it(
    'a stalled worker that lost its lease cannot overwrite the new holder or move the cursor',
    withHarness(async (h) => {
      await h.repo.setCursor(CRM, 'incremental', 'before')
      h.script(async () => {
        // The provider call hangs past the lease and another worker reclaims the job.
        h.clock.t += LEASE_MS + 1
        const at = h.now()
        const reclaimed = await h.repo.claimSyncJobs({
          limit: 10,
          at: at.toISOString(),
          leaseUntil: new Date(at.getTime() + LEASE_MS).toISOString(),
          leaseOwner: 'w2',
        })
        expect(reclaimed.map((j) => j.id)).toEqual(['stalled'])
        return page('stale-cursor')
      })
      await h.enqueue('stalled')
      await h.tick('w1')
      expect(await h.job('stalled')).toMatchObject({
        state: 'running',
        leaseOwner: 'w2',
        retryCount: 1,
      })
      expect(await h.repo.getCursor(CRM, 'incremental')).toBe('before')
      expect(await activeFor(h.repo, CRM)).toHaveLength(1)
    }),
    TIMEOUT,
  )

  it(
    'keeps one active sync per connection and kind, including direct runs and bursts',
    withHarness(async (h) => {
      h.script(() => page('x'))
      const burst = await Promise.all(
        Array.from({ length: 20 }, async (_, i) => {
          const repo = await h.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
          return enqueueSyncJob(repo, {
            id: `burst_${i}`,
            connectionId: CRM,
            kind: 'incremental',
            at: h.now().toISOString(),
          })
        }),
      )
      expect(burst.filter((r) => r.created)).toHaveLength(1)
      const active = burst.find((r) => r.created)!.job
      expect(new Set(burst.map((r) => r.job.id))).toEqual(new Set([active.id]))

      await expect(h.runtime.sync(h.repo, CRM, 'incremental')).rejects.toBeInstanceOf(
        ActiveSyncJobExistsError,
      )
      await expect(
        h.repo.saveSyncJob({ ...active, id: 'second_active', startedAt: h.now().toISOString() }),
      ).rejects.toBeInstanceOf(ActiveSyncJobExistsError)
      expect(await activeFor(h.repo, CRM)).toHaveLength(1)
      expect(h.calls()).toBe(0)

      // Another kind for the same connection is independent work.
      expect(
        (
          await enqueueSyncJob(h.repo, {
            id: 'recon',
            connectionId: CRM,
            kind: 'reconciliation',
            at: h.now().toISOString(),
          })
        ).created,
      ).toBe(true)
    }),
    TIMEOUT,
  )
})
