import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  auditLog,
  createPgliteDb,
  DrizzleInvestigationStore,
  investigationMutations,
  investigations,
  investigationTimeline,
  workspaceMemberships,
  workspaces,
  type AeraDatabase,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>
let store: DrizzleInvestigationStore

const workspaceId = 'ws_investigations'
const ownerId = 'user_owner'
const memberId = 'user_member'
const suspendedId = 'user_suspended'
const at = new Date('2026-10-13T10:00:00.000Z')

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
  store = new DrizzleInvestigationStore(db as unknown as AeraDatabase)
  await db.insert(workspaces).values({
    id: workspaceId,
    name: 'Investigation Workspace',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  })
  await db.insert(workspaceMemberships).values([
    {
      id: 'membership_owner',
      workspaceId,
      userId: ownerId,
      role: 'owner',
      status: 'active',
    },
    {
      id: 'membership_member',
      workspaceId,
      userId: memberId,
      role: 'member',
      status: 'active',
    },
    {
      id: 'membership_suspended',
      workspaceId,
      userId: suspendedId,
      role: 'member',
      status: 'suspended',
    },
  ])
})

afterEach(async () => close())

async function createInvestigation(key = 'create-1') {
  return store.create({
    workspaceId,
    actorId: ownerId,
    idempotencyKey: key,
    mutation: { title: 'Revenue drop', summary: 'Investigate the verified revenue decline.' },
    at,
  })
}

describe('DrizzleInvestigationStore', () => {
  it('replays an exact create without duplicating aggregate, timeline or audit state', async () => {
    const first = await createInvestigation()
    const replay = await createInvestigation()

    expect(first.replayed).toBe(false)
    expect(replay.replayed).toBe(true)
    expect(replay.view).toEqual(first.view)
    expect(first.view.investigation).toMatchObject({
      workspaceId,
      ownerUserId: ownerId,
      createdBy: ownerId,
      status: 'open',
      version: 1,
    })
    expect(first.view.timeline.map((event) => event.kind)).toEqual(['created'])

    expect((await db.select().from(investigations)).length).toBe(1)
    expect((await db.select().from(investigationTimeline)).length).toBe(1)
    expect((await db.select().from(auditLog)).length).toBe(1)
    expect((await db.select().from(investigationMutations)).length).toBe(1)

    await expect(
      store.create({
        workspaceId,
        actorId: ownerId,
        idempotencyKey: 'create-1',
        mutation: { title: 'Different request' },
        at,
      }),
    ).rejects.toMatchObject({ code: 'INVESTIGATION_IDEMPOTENCY_CONFLICT' })
  })

  it('uses optimistic version CAS and rolls stale mutations back without side effects', async () => {
    const created = await createInvestigation()
    const investigationId = created.view.investigation.id

    const changed = await store.manage({
      workspaceId,
      investigationId,
      actorId: ownerId,
      idempotencyKey: 'metadata-1',
      mutation: { type: 'metadata', baseVersion: 1, title: 'Revenue drop — October' },
      at: new Date('2026-10-13T10:01:00.000Z'),
    })
    expect(changed.view.investigation.version).toBe(2)

    await expect(
      store.manage({
        workspaceId,
        investigationId,
        actorId: ownerId,
        idempotencyKey: 'metadata-stale',
        mutation: { type: 'metadata', baseVersion: 1, summary: 'Stale write' },
        at: new Date('2026-10-13T10:02:00.000Z'),
      }),
    ).rejects.toMatchObject({
      code: 'INVESTIGATION_VERSION_CONFLICT',
      currentVersion: 2,
    })

    const after = await store.get(workspaceId, investigationId)
    expect(after.investigation.version).toBe(2)
    expect(after.investigation.summary).toBe('Investigate the verified revenue decline.')
    expect(after.timeline.map((event) => event.kind)).toEqual(['created', 'metadata_changed'])
    expect((await db.select().from(auditLog)).length).toBe(2)
    expect((await db.select().from(investigationMutations)).length).toBe(2)
  })

  it('keeps owner separate from participants and validates active workspace membership', async () => {
    const created = await createInvestigation()
    const investigationId = created.view.investigation.id

    const participant = await store.manage({
      workspaceId,
      investigationId,
      actorId: ownerId,
      idempotencyKey: 'participant-add',
      mutation: { type: 'participant_add', baseVersion: 1, userId: memberId },
      at: new Date('2026-10-13T10:01:00.000Z'),
    })
    expect(participant.view.participantUserIds).toEqual([memberId])
    expect(participant.view.investigation.version).toBe(2)

    const transferred = await store.manage({
      workspaceId,
      investigationId,
      actorId: ownerId,
      idempotencyKey: 'owner-transfer',
      mutation: { type: 'owner', baseVersion: 2, ownerUserId: memberId },
      at: new Date('2026-10-13T10:02:00.000Z'),
    })
    expect(transferred.view.investigation.ownerUserId).toBe(memberId)
    expect(transferred.view.investigation.version).toBe(3)
    expect(transferred.view.participantUserIds).toEqual([])
    expect(transferred.view.timeline.map((event) => event.kind)).toEqual([
      'created',
      'participant_added',
      'participant_removed',
      'owner_changed',
    ])

    await expect(
      store.manage({
        workspaceId,
        investigationId,
        actorId: ownerId,
        idempotencyKey: 'owner-suspended',
        mutation: { type: 'owner', baseVersion: 3, ownerUserId: suspendedId },
        at: new Date('2026-10-13T10:03:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'INVESTIGATION_ACTIVE_MEMBER_REQUIRED' })

    expect((await store.get(workspaceId, investigationId)).investigation.version).toBe(3)
  })

  it('enforces lifecycle contribution rules while retaining immutable conclusions', async () => {
    const created = await createInvestigation()
    const investigationId = created.view.investigation.id

    const resolved = await store.manage({
      workspaceId,
      investigationId,
      actorId: ownerId,
      idempotencyKey: 'resolve-1',
      mutation: { type: 'resolve', baseVersion: 1, conclusion: 'The decline came from lost renewals.' },
      at: new Date('2026-10-13T10:01:00.000Z'),
    })
    expect(resolved.view.investigation).toMatchObject({ status: 'resolved', version: 2 })
    expect(resolved.view.timeline.map((event) => event.kind)).toEqual([
      'created',
      'status_changed',
      'conclusion_recorded',
    ])

    await expect(
      store.append({
        workspaceId,
        investigationId,
        actorId: memberId,
        idempotencyKey: 'note-while-resolved',
        mutation: { type: 'note', baseVersion: 2, text: 'This must not be appended.' },
        at: new Date('2026-10-13T10:02:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'INVESTIGATION_INVALID_STATE' })

    const reopened = await store.manage({
      workspaceId,
      investigationId,
      actorId: ownerId,
      idempotencyKey: 'reopen-1',
      mutation: { type: 'reopen', baseVersion: 2 },
      at: new Date('2026-10-13T10:03:00.000Z'),
    })
    expect(reopened.view.investigation).toMatchObject({ status: 'open', version: 3 })
    expect(reopened.view.timeline.some((event) => event.kind === 'conclusion_recorded')).toBe(true)

    const note = await store.append({
      workspaceId,
      investigationId,
      actorId: memberId,
      idempotencyKey: 'note-after-reopen',
      mutation: { type: 'note', baseVersion: 3, text: 'Checking cohort retention next.' },
      at: new Date('2026-10-13T10:04:00.000Z'),
    })
    expect(note.view.investigation.version).toBe(4)
    expect(note.view.timeline.at(-1)).toMatchObject({ kind: 'note_added' })

    const timelineAudit = (await db.select().from(auditLog)).find(
      (entry) => entry.action === 'investigation_timeline_appended',
    )
    expect(JSON.stringify(timelineAudit?.details)).not.toContain('Checking cohort retention next.')
  })

  it('preserves Evidence producer order and replays Signal attachment by client request identity', async () => {
    const created = await createInvestigation()
    const investigationId = created.view.investigation.id
    const period = { from: '2026-10-01T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z' }

    const attached = await store.append({
      workspaceId,
      investigationId,
      actorId: memberId,
      idempotencyKey: 'signal-1',
      mutation: {
        type: 'signal',
        baseVersion: 1,
        signalId: 'sig_revenue_drop',
        period,
        signalSnapshot: { id: 'sig_revenue_drop', evidenceRefs: ['ev_b', 'ev_a'] },
        evidenceSnapshots: [
          { evidenceId: 'ev_b', snapshot: { id: 'ev_b', value: 2 } },
          { evidenceId: 'ev_a', snapshot: { id: 'ev_a', value: 1 } },
        ],
      },
      at: new Date('2026-10-13T10:01:00.000Z'),
    })
    expect(attached.view.signalAttachments[0]?.evidence).toEqual([
      { id: 'ev_b', value: 2 },
      { id: 'ev_a', value: 1 },
    ])

    const preResolvedReplay = await store.findAppendReplay({
      workspaceId,
      investigationId,
      actorId: memberId,
      idempotencyKey: 'signal-1',
      mutation: { type: 'signal', baseVersion: 1, signalId: 'sig_revenue_drop', period },
    })
    expect(preResolvedReplay).toEqual(attached.view)

    const replay = await store.append({
      workspaceId,
      investigationId,
      actorId: memberId,
      idempotencyKey: 'signal-1',
      mutation: {
        type: 'signal',
        baseVersion: 1,
        signalId: 'sig_revenue_drop',
        period,
        signalSnapshot: { id: 'sig_revenue_drop', evidenceRefs: ['ev_new'] },
        evidenceSnapshots: [{ evidenceId: 'ev_new', snapshot: { id: 'ev_new', value: 99 } }],
      },
      at: new Date('2026-10-13T11:00:00.000Z'),
    })
    expect(replay.replayed).toBe(true)
    expect(replay.view).toEqual(attached.view)

    await expect(
      store.findAppendReplay({
        workspaceId,
        investigationId,
        actorId: memberId,
        idempotencyKey: 'signal-1',
        mutation: {
          type: 'signal',
          baseVersion: 1,
          signalId: 'sig_revenue_drop',
          period: { from: period.from, to: '2026-12-01T00:00:00.000Z' },
        },
      }),
    ).rejects.toMatchObject({ code: 'INVESTIGATION_IDEMPOTENCY_CONFLICT' })

    const rows = await db
      .select()
      .from(investigationMutations)
      .where(eq(investigationMutations.workspaceId, workspaceId))
    expect(rows.length).toBe(2)
  })
})
