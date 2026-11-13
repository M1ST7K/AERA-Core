import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import * as schema from './schema'
import {
  DrizzleNotDuplicateDecisionStore,
  verifiedDuplicatePairHash,
  type VerifiedDuplicateCandidate,
} from './not-duplicate-decisions'

const at = '2026-11-06T11:00:00.000Z'
const later = '2026-11-06T11:02:00.000Z'
const next = '2026-11-06T11:03:00.000Z'
const candidate: VerifiedDuplicateCandidate = {
  workspaceId: 'ws_a',
  left: { connectionId: 'conn_a', entityType: 'deal', providerId: 'private-deal-1' },
  right: { connectionId: 'conn_a', entityType: 'deal', providerId: 'private-deal-2' },
  materialHash: 'a'.repeat(64),
}

async function setup() {
  const pg = await createPgliteDb()
  for (const workspaceId of ['ws_a', 'ws_b']) {
    await pg.db.insert(schema.workspaces).values({
      id: workspaceId,
      name: workspaceId,
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru',
    })
  }
  return { pg, store: new DrizzleNotDuplicateDecisionStore(pg.db as never) }
}

describe('0078 Data Quality not_duplicate (Core R10)', () => {
  it('requires authenticated reviewer authority and an exact material-state pair', async () => {
    const { pg, store } = await setup()
    try {
      expect(verifiedDuplicatePairHash(candidate)).toBe(
        verifiedDuplicatePairHash({
          ...candidate,
          left: candidate.right,
          right: candidate.left,
        }),
      )
      expect(() =>
        verifiedDuplicatePairHash({
          ...candidate,
          right: candidate.left,
        }),
      ).toThrow()
      expect(() =>
        verifiedDuplicatePairHash({
          ...candidate,
          materialHash: 'arbitrary',
        }),
      ).toThrow()
      await expect(
        store.mark({
          candidate,
          actorId: 'reviewer',
          reason: 'different_entities',
          canReview: false,
          at,
        }),
      ).rejects.toThrow('permission denied')
      expect(await store.observe(candidate, at)).toBe(false)
      expect(
        await store.mark({
          candidate,
          actorId: 'reviewer',
          reason: 'different_entities',
          canReview: true,
          at,
        }),
      ).toMatchObject({ created: true })
      expect(await store.observe(candidate, later)).toBe(true)
      expect(
        (
          await store.mark({
            candidate,
            actorId: 'another',
            reason: 'same_name_only',
            canReview: true,
            at: later,
          })
        ).created,
      ).toBe(false)
      expect(await store.history('ws_a', candidate, false)).toEqual([])
      expect(await store.history('ws_b', candidate, true)).toEqual([])
    } finally {
      await pg.close()
    }
  })

  it('invalidates changed material, never re-suppresses reverted data, and preserves audit', async () => {
    const { pg, store } = await setup()
    try {
      const first = await store.mark({
        candidate,
        actorId: 'reviewer',
        reason: 'different_entities',
        canReview: true,
        at,
      })
      const changed = { ...candidate, materialHash: 'b'.repeat(64) }
      expect(await store.observe(changed, later)).toBe(false)
      expect(await store.observe(candidate, next)).toBe(false)
      expect(
        (
          await store.mark({
            candidate: changed,
            actorId: 'reviewer_2',
            reason: 'related_but_distinct',
            canReview: true,
            at: next,
          })
        ).created,
      ).toBe(true)
      expect(await store.observe(changed, next)).toBe(true)
      const history = await store.history(candidate.workspaceId, candidate, true)
      expect(history).toHaveLength(2)
      expect(history.some((entry) => entry.id === first.id && entry.invalidatedAt === later)).toBe(
        true,
      )
      expect(history.find((entry) => entry.materialHash === changed.materialHash)?.actorId).toBe(
        'reviewer_2',
      )
      const snapshot = await pg.db.select().from(schema.dataQualityNotDuplicateDecisions)
      expect(JSON.stringify(snapshot)).not.toContain('private-deal-1')
      expect(JSON.stringify(snapshot)).not.toContain('private-deal-2')
    } finally {
      await pg.close()
    }
  })

  it('undo is scoped, one-time, recorded and allows a new independent decision', async () => {
    const { pg, store } = await setup()
    try {
      const initial = await store.mark({
        candidate,
        actorId: 'reviewer',
        reason: 'manual_review',
        canReview: true,
        at,
      })
      const decisionId = initial.id!
      expect(
        await store.undo({
          workspaceId: 'ws_b',
          decisionId,
          actorId: 'intruder',
          canReview: true,
          at: later,
        }),
      ).toBe(false)
      expect(
        await store.undo({
          workspaceId: 'ws_a',
          decisionId,
          actorId: 'intruder',
          canReview: false,
          at: later,
        }),
      ).toBe(false)
      expect(
        await store.undo({
          workspaceId: 'ws_a',
          decisionId,
          actorId: 'reviewer_2',
          canReview: true,
          at: later,
        }),
      ).toBe(true)
      expect(
        await store.undo({
          workspaceId: 'ws_a',
          decisionId,
          actorId: 'reviewer_2',
          canReview: true,
          at: next,
        }),
      ).toBe(false)
      expect(await store.observe(candidate, next)).toBe(false)
      expect(
        (
          await store.mark({
            candidate,
            actorId: 'reviewer',
            reason: 'different_entities',
            canReview: true,
            at: next,
          })
        ).created,
      ).toBe(true)
      const history = await store.history('ws_a', candidate, true)
      expect(history).toHaveLength(2)
      expect(history.find((x) => x.id === decisionId)).toMatchObject({
        undoneBy: 'reviewer_2',
        undoneAt: later,
        actorId: 'reviewer',
      })
    } finally {
      await pg.close()
    }
  })
})
