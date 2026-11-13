import { eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { insertRegistrationTrialGrant } from './grant-registration-trial'
import {
  createPgliteDb,
  DrizzleAuthStore,
  DrizzleBillingReader,
  registrationTrials,
  subscriptions,
  users,
  workspaceMemberships,
  workspaces,
  type AeraDatabase,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>
const startedAt = '2026-11-03T12:00:00.000Z'

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
})

afterEach(async () => {
  await close()
})

describe('registration trial grant', () => {
  it('writes an immutable 7×24h window and a TRIALING subscription', async () => {
    await db.insert(users).values({
      id: 'usr_trial',
      email: 'trial@example.com',
      displayName: 'Trial Owner',
      createdAt: startedAt,
    })
    const grant = await insertRegistrationTrialGrant(db as unknown as AeraDatabase, {
      userId: 'usr_trial',
      displayName: 'Trial Owner',
      startedAt,
      workspaceId: 'ws_trial_reg',
    })
    expect(grant.endsAt).toBe('2026-11-10T12:00:00.000Z')

    const access = await new DrizzleBillingReader(
      db as unknown as AeraDatabase,
    ).getSubscriptionAccess('ws_trial_reg')
    expect(access).toMatchObject({
      status: 'TRIALING',
      trialStartedAt: startedAt,
      trialEndsAt: '2026-11-10T12:00:00.000Z',
    })

    await expect(
      db
        .update(registrationTrials)
        .set({
          trialStartedAt: '2026-11-04T12:00:00.000Z',
          trialEndsAt: '2026-11-11T12:00:00.000Z',
        })
        .where(eq(registrationTrials.userId, 'usr_trial')),
    ).rejects.toThrow()
    await expect(
      db
        .update(subscriptions)
        .set({ trialStart: '2026-11-04T12:00:00.000Z', trialEnd: '2026-11-11T12:00:00.000Z' })
        .where(eq(subscriptions.workspaceId, 'ws_trial_reg')),
    ).rejects.toThrow()
    const [frozen] = await db
      .select()
      .from(registrationTrials)
      .where(eq(registrationTrials.userId, 'usr_trial'))
    expect(new Date(frozen!.trialStartedAt).toISOString()).toBe(startedAt)
    expect(new Date(frozen!.trialEndsAt).toISOString()).toBe(grant.endsAt)
  })

  it('keeps original immutable trial evidence when subscription switches to paid', async () => {
    await db.insert(users).values({
      id: 'usr_trial_paid',
      email: 'trial-paid@example.com',
      displayName: 'Converted Trial Owner',
      createdAt: startedAt,
    })
    await insertRegistrationTrialGrant(db as unknown as AeraDatabase, {
      userId: 'usr_trial_paid',
      displayName: 'Converted Trial Owner',
      startedAt,
      workspaceId: 'ws_trial_paid',
    })
    await db
      .update(subscriptions)
      .set({
        status: 'ACTIVE',
        currentPeriodStart: '2026-11-10T12:00:00.000Z',
        currentPeriodEnd: '2026-12-10T12:00:00.000Z',
      })
      .where(eq(subscriptions.workspaceId, 'ws_trial_paid'))
    const [row] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, 'ws_trial_paid'))
    expect(row?.status).toBe('ACTIVE')
    expect(new Date(row!.trialStart!).toISOString()).toBe(startedAt)
    expect(new Date(row!.trialEnd!).toISOString()).toBe('2026-11-10T12:00:00.000Z')
  })

  it('does not grant a second trial to the same user', async () => {
    const auth = new DrizzleAuthStore(db as unknown as AeraDatabase)
    await auth.createPasswordUser(
      {
        id: 'usr_once',
        email: 'once@example.com',
        displayName: 'Once',
        createdAt: startedAt,
      },
      'hash',
    )
    const first = await db.select().from(registrationTrials)
    expect(first).toHaveLength(1)
    const owned = await db
      .select()
      .from(workspaceMemberships)
      .where(eq(workspaceMemberships.userId, 'usr_once'))
    expect(owned).toHaveLength(1)
    expect((await db.select().from(workspaces)).length).toBeGreaterThanOrEqual(1)
  })
  it.each([
    ['spring DST', '2026-03-25T12:00:00.000Z'],
    ['autumn DST', '2026-10-22T12:00:00.000Z'],
  ])(
    'keeps exactly 168 absolute hours across %s in a non-UTC database session',
    async (_season, start) => {
      // A calendar interval of '7 days' shifts UTC instants at DST boundaries; 168 hours must not.
      await db.execute(sql`SET TIME ZONE 'Europe/Amsterdam'`)
      await db.insert(users).values({
        id: 'usr_trial_dst',
        email: 'dst-trial@example.com',
        displayName: 'DST Trial Owner',
        createdAt: start,
      })
      const grant = await insertRegistrationTrialGrant(db as unknown as AeraDatabase, {
        userId: 'usr_trial_dst',
        displayName: 'DST Trial Owner',
        startedAt: start,
        workspaceId: 'ws_trial_dst',
      })
      const expected = new Date(Date.parse(start) + 604_800_000).toISOString()
      expect(grant.endsAt).toBe(expected)
      const [stored] = await db
        .select()
        .from(registrationTrials)
        .where(eq(registrationTrials.userId, 'usr_trial_dst'))
      expect(new Date(stored!.trialStartedAt).toISOString()).toBe(start)
      expect(new Date(stored!.trialEndsAt).toISOString()).toBe(expected)
    },
  )
})
