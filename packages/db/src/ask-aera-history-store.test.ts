import { randomUUID } from 'node:crypto'
import type { AskPendingActionRecord, IdempotencyStore, RateWindowStore } from '@aera/domain'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  DrizzleAskAeraHistoryStore,
  DrizzleAskPendingActionStore,
  DrizzleIdempotencyStore,
  DrizzleRateWindowStore,
  MemoryAskPendingActionStore,
  MemoryIdempotencyStore,
  MemoryRateWindowStore,
} from './ask-aera-history-store'
import { createPgliteDb, createPostgresDb, migrateDatabaseUrl } from './index'
import * as s from './schema'

/**
 * Migration 0129 applied through the full PGlite chain (0001 → 0129): Ask history keeps blocks
 * and a pending action is claimed exactly once, with the same rules in memory and PostgreSQL.
 */

const workspaceId = 'ws_ask_actions'
const at = '2026-11-25T10:00:00.000Z'
const action = (id: string): AskPendingActionRecord => ({
  id,
  workspaceId,
  actorId: 'usr_owner',
  sessionId: 'session_1',
  tool: 'tasks.create',
  risk: 'T1',
  args: { title: 'Позвонить' },
  argsHash: 'a'.repeat(64),
  preview: { title: 'Создать задачу', changes: [] },
  status: 'proposed',
  createdAt: at,
  expiresAt: '2026-11-25T10:30:00.000Z',
  decidedAt: null,
  result: null,
  failure: null,
})

async function pglite() {
  const pg = await createPgliteDb()
  await pg.db.insert(s.workspaces).values({
    id: workspaceId,
    name: 'Ask actions',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru',
  })
  return pg
}

// Applying the whole migration chain takes seconds on a loaded machine.
describe(
  'Ask history and pending actions on PostgreSQL (migration 0129)',
  { timeout: 60_000 },
  () => {
    it('stores answer blocks with the assistant turn', async () => {
      const pg = await pglite()
      try {
        const history = new DrizzleAskAeraHistoryStore(pg.db)
        const blocks = [{ type: 'text', md: 'Оплаты: 485 000 ₽' }]
        await history.append([
          {
            id: 'm1',
            workspaceId,
            userId: 'u',
            sessionId: 's',
            role: 'user',
            text: 'Сколько?',
            kind: null,
            createdAt: at,
          },
          {
            id: 'm2',
            workspaceId,
            userId: 'u',
            sessionId: 's',
            role: 'assistant',
            text: 'Оплаты',
            kind: 'open',
            blocks,
            createdAt: '2026-11-25T10:00:01.000Z',
          },
        ])
        const turns = await history.listRecent(workspaceId, 'u', 10)
        expect(turns.map((turn) => turn.blocks)).toEqual([null, blocks])
      } finally {
        await pg.close()
      }
    })

    for (const [name, make] of [
      [
        'postgres',
        async () => {
          const pg = await pglite()
          return { store: new DrizzleAskPendingActionStore(pg.db), close: pg.close }
        },
      ],
      ['memory', async () => ({ store: new MemoryAskPendingActionStore(), close: async () => {} })],
    ] as const)
      it(`claims a proposal once, only for its actor, session and hash before expiry (${name})`, async () => {
        const { store, close } = await make()
        try {
          await store.create(action('11111111-1111-4111-8111-111111111111'))
          const base = {
            workspaceId,
            id: '11111111-1111-4111-8111-111111111111',
            actorId: 'usr_owner',
            sessionId: 'session_1',
            argsHash: 'a'.repeat(64),
            now: '2026-11-25T10:05:00.000Z',
          }
          expect(await store.claim({ ...base, actorId: 'usr_other' })).toBeNull()
          expect(await store.claim({ ...base, sessionId: 'session_2' })).toBeNull()
          expect(await store.claim({ ...base, argsHash: 'b'.repeat(64) })).toBeNull()
          expect(await store.claim({ ...base, now: '2026-11-25T10:31:00.000Z' })).toBeNull()
          const claims = await Promise.all([store.claim(base), store.claim(base)])
          expect(claims.filter(Boolean)).toHaveLength(1)
          expect(await store.claim(base)).toBeNull()
          await store.finish(workspaceId, base.id, {
            status: 'confirmed',
            result: { href: '/work/tasks/t1' },
          })
          expect(await store.get(workspaceId, base.id)).toMatchObject({
            status: 'confirmed',
            result: { href: '/work/tasks/t1' },
          })
          expect(await store.get('ws_other', base.id)).toBeNull()

          await store.create(action('22222222-2222-4222-8222-222222222222'))
          const close2 = {
            workspaceId,
            id: '22222222-2222-4222-8222-222222222222',
            actorId: 'usr_owner',
            now: at,
          }
          expect(
            await store.close({ ...close2, actorId: 'usr_other', status: 'rejected' }),
          ).toBeNull()
          expect(await store.close({ ...close2, status: 'rejected' })).toMatchObject({
            status: 'rejected',
          })
          expect(await store.claim({ ...base, id: close2.id })).toBeNull()
        } finally {
          await close()
        }
      })
  },
)

// ── Migration 0130: request guards shared by every API instance ──────────────────────────────

async function rateContract(store: RateWindowStore, key: string) {
  const windowStart = '2026-11-26T10:00:00.000Z'
  const now = '2026-11-26T10:00:15.000Z'
  // Twenty-five concurrent questions: every one is counted once.
  const counts = await Promise.all(
    Array.from({ length: 25 }, () => store.hit({ key, windowStart, now })),
  )
  expect([...counts].sort((a, b) => a - b)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1))
  expect(counts.filter((count) => count > 20)).toHaveLength(5)
  // The next minute starts again; another caller has its own count.
  expect(
    await store.hit({
      key,
      windowStart: '2026-11-26T10:01:00.000Z',
      now: '2026-11-26T10:01:01.000Z',
    }),
  ).toBe(1)
  expect(await store.hit({ key: `${key}:other`, windowStart, now })).toBe(1)
}

async function idempotencyContract(store: IdempotencyStore, ws: string) {
  const now = '2026-11-26T10:00:00.000Z'
  const claim = (key: string, fingerprint = 'f1', at = now) =>
    store.claim({
      workspaceId: ws,
      key,
      fingerprint,
      now: at,
      pendingUntil: new Date(Date.parse(at) + 120_000).toISOString(),
    })
  // Two racing requests: exactly one claims, the other sees it pending.
  const racing = await Promise.all([claim('k1'), claim('k1')])
  expect(racing.map((item) => item.state).sort()).toEqual(['claimed', 'pending'])
  await store.complete({
    workspaceId: ws,
    key: 'k1',
    result: { message: { id: 'm1' } },
    expiresAt: '2026-11-27T10:00:00.000Z',
  })
  expect(await claim('k1')).toEqual({
    state: 'done',
    fingerprint: 'f1',
    result: { message: { id: 'm1' } },
  })
  // A failed send gives the key back; a finished one is not released.
  expect((await claim('k2')).state).toBe('claimed')
  await store.release(ws, 'k2')
  expect((await claim('k2')).state).toBe('claimed')
  await store.release(ws, 'k1')
  expect((await claim('k1')).state).toBe('done')
  // An abandoned claim lapses; after the TTL a key is free and the row is cleaned up.
  expect((await claim('k2', 'f1', '2026-11-26T10:03:00.000Z')).state).toBe('claimed')
  expect((await claim('k1', 'f1', '2026-11-27T10:00:01.000Z')).state).toBe('claimed')
  expect(await store.purgeExpired('2026-11-28T00:00:00.000Z')).toBe(2)
  expect((await claim('k1', 'f2', '2026-11-28T00:00:01.000Z')).state).toBe('claimed')
}

describe('request guards (migration 0130)', { timeout: 60_000 }, () => {
  it('counts and claims the same way in memory and on PGlite', async () => {
    await rateContract(new MemoryRateWindowStore(), 'ask:usr_1')
    await idempotencyContract(new MemoryIdempotencyStore(), workspaceId)
    const pg = await pglite()
    try {
      await rateContract(new DrizzleRateWindowStore(pg.db), 'ask:usr_1')
      await idempotencyContract(new DrizzleIdempotencyStore(pg.db), workspaceId)
    } finally {
      await pg.close()
    }
  })
})

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']

describe.skipIf(!DATABASE_URL)('request guards on real PostgreSQL (migration 0130)', () => {
  let pg: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })

  it('counts concurrent hits once each and lets one of two racing requests claim a key', async () => {
    const ws = `ws_m130_${randomUUID().slice(0, 8)}`
    await pg.db.execute(
      sql`insert into workspaces (id, name, base_currency, timezone, locale) values (${ws}, 'm', 'RUB', 'UTC', 'ru-RU')`,
    )
    await rateContract(new DrizzleRateWindowStore(pg.db), `ask:${ws}`)
    await idempotencyContract(new DrizzleIdempotencyStore(pg.db), ws)
  })
})
