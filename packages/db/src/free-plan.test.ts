import { resolveEffectiveAccess } from '@aera/domain'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { emailVerificationState } from './auth-schema'
import { activateRepricedCatalog } from './billing-catalog-activation'
import { DrizzleAiRequestMeter, DrizzleBillingReader } from './billing-reader'
import { freePlanApplies, freePlanStatus, normalizeE164, recordOwnerPhone } from './free-plan-store'
import { inheritRegistrationTrial, insertRegistrationTrialGrant } from './grant-registration-trial'
import { createPgliteDb, freePlanGrants, users, workspaces, type AeraDatabase } from './index'

let db: Awaited<ReturnType<typeof createPgliteDb>>['db']
let close: () => Promise<void>
const aera = () => db as unknown as AeraDatabase
const startedAt = '2026-11-01T09:00:00.000Z'
const afterTrial = new Date('2026-11-21T09:00:00.000Z')

async function phone(userId: string, number: string, tg = `tg_${userId}`) {
  return recordOwnerPhone(aera(), {
    userId,
    senderTelegramUserId: tg,
    contactTelegramUserId: tg,
    phone: number,
    at: new Date(startedAt),
  })
}

async function owner(id: string, email: string, verified: boolean, number: string | null = null) {
  await db.insert(users).values({ id, email, displayName: id, createdAt: startedAt })
  if (verified)
    await db.insert(emailVerificationState).values({ userId: id, verifiedAt: startedAt })
  await insertRegistrationTrialGrant(aera(), {
    userId: id,
    displayName: id,
    startedAt,
    workspaceId: `ws_${id}`,
  })
  if (number) await phone(id, number)
}

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
})
afterEach(async () => close())

describe('Free plan', () => {
  it('a deploy alone grants nothing: without a newer list on sale the ended trial stays frozen', async () => {
    await owner('usr_a', 'a@example.com', true)
    expect(await freePlanApplies(aera(), 'ws_usr_a', afterTrial)).toBe(false)
    const access = await new DrizzleBillingReader(aera()).getSubscriptionAccess('ws_usr_a')
    expect(resolveEffectiveAccess({ subscription: access!, now: afterTrial })).toMatchObject({
      mode: 'BLOCKED',
      reason: 'TRIAL_EXPIRED',
    })
  })

  it('after an unpaid trial the verified owner continues on Free: no integrations, 15 credits once', async () => {
    await owner('usr_a', 'a@example.com', true, '+7 916 123-45-67')
    await activateRepricedCatalog(aera(), '2026-11-15T00:00:00.000Z')

    // The 7×24h trial is never shortened: inside it the workspace is not on Free.
    expect(await freePlanApplies(aera(), 'ws_usr_a', new Date('2026-11-05T09:00:00.000Z'))).toBe(
      false,
    )

    const access = await new DrizzleBillingReader(aera()).getSubscriptionAccess('ws_usr_a')
    expect(access).toMatchObject({ freePlan: true })
    expect(resolveEffectiveAccess({ subscription: access!, now: afterTrial })).toMatchObject({
      mode: 'FULL',
      reason: 'FREE_ACCESS',
    })
    const meter = new DrizzleAiRequestMeter(aera())
    // No seat, contact, deal or pipeline limits on Free.
    expect(await meter.planTerms('ws_usr_a', afterTrial)).toBeNull()
    expect((await meter.getUsage('ws_usr_a', afterTrial)).limit).toBe(15)
    const [workspace] = await db
      .select({ sources: workspaces.maxBusinessConnections })
      .from(workspaces)
      .where(eq(workspaces.id, 'ws_usr_a'))
    expect(workspace!.sources).toBe(0)
  })

  it('one Free workspace per verified owner email and per phone', async () => {
    await activateRepricedCatalog(aera(), '2026-11-15T00:00:00.000Z')
    await owner('usr_unverified', 'u@example.com', false, '+79160000001')
    expect(await freePlanApplies(aera(), 'ws_usr_unverified', afterTrial)).toBe(false)

    await owner('usr_a', 'a@example.com', true, '+79161234567')
    expect(await freePlanApplies(aera(), 'ws_usr_a', afterTrial)).toBe(true)

    // A second workspace of the same owner inherits the ended trial but gets no second Free.
    await db.insert(workspaces).values({
      id: 'ws_usr_a_second',
      name: 'Second',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
    })
    await inheritRegistrationTrial(aera(), {
      workspaceId: 'ws_usr_a_second',
      ownerUserId: 'usr_a',
      at: afterTrial.toISOString(),
    })
    expect(await freePlanApplies(aera(), 'ws_usr_a_second', afterTrial)).toBe(false)

    // The same email in another letter case is the same identity.
    await owner('usr_a_again', 'A@Example.com', true, '+79169999999')
    expect(await freePlanApplies(aera(), 'ws_usr_a_again', afterTrial)).toBe(false)

    // The same phone (written as a national number) on a new account gets no second Free.
    await owner('usr_b', 'b@example.com', true, '89161234567')
    expect(await freePlanApplies(aera(), 'ws_usr_b', afterTrial)).toBe(false)
    expect(await db.select().from(freePlanGrants)).toHaveLength(1)
  })

  it('without a verified phone the trial stays frozen with a phone step', async () => {
    await activateRepricedCatalog(aera(), '2026-11-15T00:00:00.000Z')
    await owner('usr_c', 'c@example.com', true)
    expect(await freePlanStatus(aera(), 'ws_usr_c', afterTrial)).toEqual({
      free: false,
      step: 'VERIFY_PHONE',
    })
    const access = await new DrizzleBillingReader(aera()).getSubscriptionAccess('ws_usr_c')
    expect(access).toMatchObject({ freePlanStep: 'VERIFY_PHONE' })
    expect(resolveEffectiveAccess({ subscription: access!, now: afterTrial })).toMatchObject({
      mode: 'BLOCKED',
      reason: 'TRIAL_EXPIRED',
    })
    // A phone card shared from another Telegram account is refused and verifies nothing.
    expect(
      await recordOwnerPhone(aera(), {
        userId: 'usr_c',
        senderTelegramUserId: 'tg_c',
        contactTelegramUserId: 'tg_someone_else',
        phone: '+79165550000',
        at: afterTrial,
      }),
    ).toBe('NOT_OWN_CONTACT')
    expect(await freePlanStatus(aera(), 'ws_usr_c', afterTrial)).toMatchObject({ free: false })
    expect(await phone('usr_c', '+79165550000', 'tg_c')).toBe('VERIFIED')
    expect(await freePlanStatus(aera(), 'ws_usr_c', afterTrial)).toEqual({ free: true, step: null })
  })

  it('normalises phones to E.164', () => {
    expect(normalizeE164('+7 (916) 123-45-67')).toBe('+79161234567')
    expect(normalizeE164('89161234567')).toBe('+79161234567')
    expect(normalizeE164('79161234567')).toBe('+79161234567')
    expect(normalizeE164('12')).toBeNull()
  })
})
