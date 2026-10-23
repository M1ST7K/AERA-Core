import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { EntitlementError, defineCapabilities, type Connection, type SyncJob } from '@aera/domain'
import { enqueueSyncJob, type WorkspaceRepository } from '@aera/ingestion'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  connections,
  createPgliteDb,
  createPostgresDb,
  DrizzleTenantStore,
  migrateDatabaseUrl,
  MIGRATIONS_FOLDER,
  schema,
  syncJobs,
  workspaces,
  type AeraDatabase,
} from './index'

const AT = '2026-09-20T12:00:00.000Z'

const workspace = (id: string) => ({
  id,
  name: id,
  baseCurrency: 'RUB',
  timezone: 'Europe/Moscow',
  locale: 'ru-RU',
})

const connection = (id: string, workspaceId: string) => ({
  id,
  workspaceId,
  kind: 'business' as const,
  position: 1,
  providerKey: 'mock-crm',
  providerVersion: '1',
  displayName: id,
  accountDescriptor: id,
  category: 'crm',
  capabilities: {},
  status: 'healthy' as const,
})

const job = (id: string, overrides: Partial<typeof syncJobs.$inferInsert> = {}) => ({
  id,
  workspaceId: 'ws_a',
  connectionId: 'conn_a',
  kind: 'incremental',
  state: 'queued' as const,
  startedAt: AT,
  ...overrides,
})

const pgCode = (error: unknown): string | undefined => {
  for (let e: unknown = error; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

describe('sync_jobs constraints (PGlite)', () => {
  let db: Awaited<ReturnType<typeof createPgliteDb>>['db']
  let close: () => Promise<void>

  beforeAll(async () => {
    ;({ db, close } = await createPgliteDb())
    await db.insert(workspaces).values([workspace('ws_a'), workspace('ws_b')])
    await db
      .insert(connections)
      .values([connection('conn_a', 'ws_a'), connection('conn_b', 'ws_b')])
  })

  afterAll(async () => {
    await close()
  })

  it('the database allows at most one active job per connection and kind', async () => {
    await db.insert(syncJobs).values(job('active_1'))
    for (const state of ['queued', 'running', 'rate_limited'] as const) {
      const error = await db
        .insert(syncJobs)
        .values(job(`dup_${state}`, { state }))
        .then(
          () => undefined,
          (e: unknown) => e,
        )
      expect(pgCode(error)).toBe('23505')
    }
    // Finished history, other kinds and other connections are unconstrained.
    await db
      .insert(syncJobs)
      .values([
        job('done_1', { state: 'succeeded' }),
        job('dead_1', { state: 'dead_lettered' }),
        job('recon_1', { kind: 'reconciliation' }),
        job('other_1', { workspaceId: 'ws_b', connectionId: 'conn_b' }),
      ])
    await db.update(syncJobs).set({ state: 'succeeded' }).where(eq(syncJobs.id, 'active_1'))
    await db.insert(syncJobs).values(job('active_2'))
  })
})

describe('migration 0004 on a database with legacy sync jobs', () => {
  let dir: string

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aera-migrations-'))
    await cp(MIGRATIONS_FOLDER, dir, { recursive: true })
  })

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('cancels duplicate active jobs and gives legacy running jobs a lease', async () => {
    const journalPath = join(dir, 'meta', '_journal.json')
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
      entries: Array<{ tag: string }>
    }
    const upTo = journal.entries.findIndex((e) => e.tag.startsWith('0004_'))
    await writeFile(
      journalPath,
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, upTo) }),
    )

    const client = new PGlite()
    try {
      const db = drizzle(client)
      await migrate(db, { migrationsFolder: dir })
      await client.exec(`
        insert into workspaces (id, name, base_currency, timezone, locale)
          values ('ws_legacy', 'legacy', 'RUB', 'Europe/Moscow', 'ru-RU');
        insert into connections (id, workspace_id, kind, position, provider_key, provider_version,
            display_name, account_descriptor, category, capabilities, status)
          values ('conn_legacy', 'ws_legacy', 'business', 1, 'mock-crm', '1', 'c', 'c', 'crm', '{}',
            'healthy');
        insert into sync_jobs (id, workspace_id, connection_id, kind, state, started_at) values
          ('old_queued', 'ws_legacy', 'conn_legacy', 'incremental', 'queued', '2026-09-20T10:00:00Z'),
          ('old_running', 'ws_legacy', 'conn_legacy', 'incremental', 'running', '2026-09-20T11:00:00Z'),
          ('old_rate', 'ws_legacy', 'conn_legacy', 'incremental', 'rate_limited', '2026-09-20T09:00:00Z'),
          ('old_done', 'ws_legacy', 'conn_legacy', 'incremental', 'succeeded', '2026-09-20T08:00:00Z'),
          ('old_recon', 'ws_legacy', 'conn_legacy', 'reconciliation', 'queued', '2026-09-20T10:00:00Z');
        insert into sync_jobs (id, workspace_id, connection_id, kind, state, started_at, lease_expires_at)
          values ('leased_initial', 'ws_legacy', 'conn_legacy', 'initial', 'running',
            '2026-09-20T11:00:00Z', '2026-09-20T11:05:00Z');
      `)

      await writeFile(journalPath, JSON.stringify(journal))
      await migrate(db, { migrationsFolder: dir })

      const { rows } = await client.query<{
        id: string
        state: string
        error_code: string | null
        lease: string | null
      }>(
        `select id, state, error_code, to_char(lease_expires_at at time zone 'UTC', 'HH24:MI') as lease
           from sync_jobs order by id`,
      )
      expect(rows).toEqual([
        { id: 'leased_initial', state: 'running', error_code: null, lease: '11:05' },
        { id: 'old_done', state: 'succeeded', error_code: null, lease: null },
        { id: 'old_queued', state: 'cancelled', error_code: 'COALESCED', lease: null },
        { id: 'old_rate', state: 'cancelled', error_code: 'COALESCED', lease: null },
        { id: 'old_recon', state: 'queued', error_code: null, lease: null },
        { id: 'old_running', state: 'running', error_code: null, lease: '11:30' },
      ])
    } finally {
      await client.close()
    }
  }, 60_000)
})

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']

// CI sets AERA_REQUIRE_REAL_PG so that losing the database URL fails the run instead of
// silently skipping the concurrency guarantee.
describe.runIf(process.env['AERA_REQUIRE_REAL_PG'] === '1')('real PostgreSQL requirement', () => {
  it('AERA_TEST_DATABASE_URL is set', () => {
    expect(DATABASE_URL, 'AERA_TEST_DATABASE_URL must point at a disposable database').toBeTruthy()
  })
})

/**
 * PGlite has a single connection, so it cannot show two processes racing. This suite runs
 * against a real PostgreSQL server when AERA_TEST_DATABASE_URL points at a disposable database.
 * It drops and recreates the `public` and `drizzle` schemas, so never point it at real data.
 */
describe.skipIf(!DATABASE_URL)('sync_jobs across concurrent processes (PostgreSQL)', () => {
  const processes: Array<{ db: AeraDatabase; close: () => Promise<void> }> = []
  let repos: WorkspaceRepository[]

  beforeAll(async () => {
    const admin = createPostgresDb(DATABASE_URL!)
    await admin.db.execute(sql`drop schema if exists public cascade`)
    await admin.db.execute(sql`drop schema if exists drizzle cascade`)
    await admin.db.execute(sql`create schema public`)
    await admin.close()
    await migrateDatabaseUrl(DATABASE_URL!)
    for (let i = 0; i < 2; i += 1) processes.push(createPostgresDb(DATABASE_URL!))
    const [first] = processes
    await first!.db.insert(schema.workspaces).values(workspace('ws_race'))
    await first!.db
      .insert(schema.connections)
      .values(['conn_r1', 'conn_r2', 'conn_r3'].map((id) => connection(id, 'ws_race')))
    repos = await Promise.all(
      processes.map((p) => new DrizzleTenantStore(p.db).forWorkspace('ws_race')),
    )
  }, 60_000)

  afterAll(async () => {
    await Promise.all(processes.map((p) => p.close()))
  })

  it('concurrent enqueues from two processes create exactly one active job', async () => {
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        enqueueSyncJob(repos[i % 2]!, {
          id: `race_${i}`,
          connectionId: 'conn_r1',
          kind: 'incremental',
          at: AT,
        }),
      ),
    )
    expect(results.filter((r) => r.created)).toHaveLength(1)
    expect(new Set(results.map((r) => r.job.id)).size).toBe(1)
    const active = (await repos[0]!.listSyncJobs('conn_r1')).filter((j) => j.state === 'queued')
    expect(active).toHaveLength(1)
  })

  it('atomically consumes OAuth state across independent PostgreSQL connections and adapter restarts', async () => {
    await processes[0]!.db.insert(schema.users).values({
      id: 'oauth-race-owner',
      email: 'oauth-race@example.com',
      displayName: 'OAuth owner',
    })
    const input = {
      nonceHash: 'f'.repeat(64),
      userId: 'oauth-race-owner',
      provider: 'oauth-provider',
      consumedAt: AT,
      expiresAt: new Date(Date.parse(AT) + 600_000).toISOString(),
    }
    const accepted = await Promise.all(
      Array.from({ length: 40 }, (_, index) => repos[index % 2]!.consumeOAuthState(input)),
    )
    expect(accepted.filter(Boolean)).toHaveLength(1)
    const restarted = new DrizzleTenantStore(processes[1]!.db)
    expect(await (await restarted.forWorkspace('ws_race')).consumeOAuthState(input)).toBe(false)
  })

  it('concurrent claims from two processes never hand one job to both', async () => {
    const kinds = ['initial', 'reconciliation'] as const
    for (const connectionId of ['conn_r1', 'conn_r2', 'conn_r3'])
      for (const kind of kinds)
        await enqueueSyncJob(repos[0]!, {
          id: `c_${connectionId}_${kind}`,
          connectionId,
          kind,
          at: AT,
        })
    const claims = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        repos[i % 2]!.claimSyncJobs({
          limit: 1,
          at: AT,
          leaseUntil: '2026-09-20T12:10:00.000Z',
          leaseOwner: `owner_${i}`,
        }),
      ),
    )
    const claimed: SyncJob[] = claims.flat()
    const ids = claimed.map((j) => j.id)
    expect(new Set(ids).size).toBe(ids.length)
    // conn_r1 incremental from the previous test is claimable too.
    expect(ids).toHaveLength(7)
    for (const j of claimed)
      expect((await repos[0]!.getSyncJob(j.id))?.leaseOwner).toBe(j.leaseOwner)
  })

  describe('business source slots', () => {
    let slotRepos: WorkspaceRepository[]

    const sealed = (connectionId: string, providerKey: string) => ({
      workspaceId: 'ws_slots',
      connectionId,
      providerKey,
      iv: 'AA==',
      tag: 'AA==',
      ciphertext: 'AA==',
      keyVersion: 1,
      createdAt: AT,
      rotatedAt: null,
      expiresAt: null,
    })

    const business = (id: string, providerKey: string, position: number): Connection => ({
      id,
      workspaceId: 'ws_slots',
      kind: 'business',
      position,
      providerKey,
      providerVersion: '1',
      displayName: id,
      accountDescriptor: id,
      category: 'crm',
      capabilities: defineCapabilities({}),
      health: { status: 'syncing', errorCount: 0 },
      createdAt: AT,
    })

    const bundle = (id: string, providerKey: string, position: number) =>
      slotRepos[0]!.createConnectionBundle({
        connection: business(id, providerKey, position),
        credential: sealed(id, providerKey),
        audit: {
          id: `aud_${id}`,
          actorId: 'owner',
          action: 'connection_created',
          targetType: 'connection',
          targetId: id,
          at: AT,
          details: { providerKey },
        },
      })

    beforeAll(async () => {
      await processes[0]!.db.insert(schema.workspaces).values(workspace('ws_slots'))
      slotRepos = await Promise.all(
        processes.map((p) => new DrizzleTenantStore(p.db).forWorkspace('ws_slots')),
      )
      await bundle('slot_seed_1', 'mock-crm', 99)
      await bundle('slot_seed_2', 'mock-commerce', 99)
    })

    it('lets exactly one of 20 concurrent creates take the last business slot', async () => {
      const attempts = await Promise.all(
        Array.from({ length: 20 }, (_, i) => {
          const id = `slot_race_${i}`
          return slotRepos[i % 2]!.createConnectionBundle({
            connection: business(id, `provider_${i}`, 99),
            credential: sealed(id, `provider_${i}`),
            audit: {
              id: `aud_${id}`,
              actorId: 'owner',
              action: 'connection_created',
              targetType: 'connection',
              targetId: id,
              at: AT,
              details: {},
            },
          }).then(
            (connection) => ({ ok: true as const, connection }),
            (error: unknown) => ({ ok: false as const, error }),
          )
        }),
      )
      const wins = attempts.filter((result) => result.ok)
      const losses = attempts.filter((result) => !result.ok)
      expect(wins).toHaveLength(1)
      expect(losses).toHaveLength(19)
      for (const loss of losses) {
        if (!loss.ok) expect(loss.error).toBeInstanceOf(EntitlementError)
      }
      const winner = wins[0]!.connection
      expect(winner.position).toBe(3)
      const listed = await slotRepos[0]!.listConnections()
      const businessRows = listed.filter((c) => c.kind === 'business')
      expect(businessRows).toHaveLength(3)
      expect(new Set(businessRows.map((c) => c.position)).size).toBe(3)
      expect(new Set(businessRows.map((c) => c.position))).toEqual(new Set([1, 2, 3]))
      expect(await slotRepos[0]!.getCredential(winner.id)).toBeTruthy()
      const created = (await slotRepos[0]!.listAudit()).filter(
        (entry) => entry.action === 'connection_created',
      )
      expect(created).toHaveLength(3)
      for (let i = 0; i < 20; i += 1) {
        const id = `slot_race_${i}`
        if (id === winner.id) continue
        expect(await slotRepos[0]!.getConnection(id)).toBeUndefined()
        expect(await slotRepos[0]!.getCredential(id)).toBeUndefined()
      }
    })
  })
})
