import type { AskPendingActionRecord } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import {
  DrizzleAskAeraHistoryStore,
  DrizzleAskPendingActionStore,
  MemoryAskPendingActionStore,
} from './ask-aera-history-store'
import { createPgliteDb } from './index'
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
