import { createHash } from 'node:crypto'
import { OPERATOR_UNLIMITED } from '@aera/domain'
import { and, eq, gt, isNull, lte, ne, or } from 'drizzle-orm'

import { emailVerificationState } from './auth-schema'
import { planPrices } from './billing-schema'
import { freePlanGrants, ownerPhoneVerifications, registrationTrials } from './onboarding-schema'
import { users, workspaces } from './schema'
import type { AeraDatabase } from './store'

/** SHA-256 of the trimmed, lower-cased email: the anti-abuse key, never the email itself. */
export function freePlanEmailKey(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex')
}

/** True while a plan price of a list newer than 2026-10 (2026-11 or 2026-12) is on sale. */
export async function newPriceListOnSale(db: AeraDatabase, at: Date): Promise<boolean> {
  const iso = at.toISOString()
  const [row] = await db
    .select({ id: planPrices.id })
    .from(planPrices)
    .where(
      and(
        or(eq(planPrices.catalogVersion, '2026-11'), eq(planPrices.catalogVersion, '2026-12')),
        lte(planPrices.activeFrom, iso),
        or(isNull(planPrices.activeUntil), gt(planPrices.activeUntil, iso)),
      ),
    )
    .limit(1)
  return row !== undefined
}

/**
 * A phone in E.164 form: `+` and 8–15 digits. A Russian national number starting with 8 becomes +7.
 * Null when it cannot be a phone.
 */
export function normalizeE164(phone: string): string | null {
  let digits = phone.replace(/[^\d]/g, '')
  if (digits.length === 11 && digits.startsWith('8') && !phone.trim().startsWith('+'))
    digits = `7${digits.slice(1)}`
  return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null
}

/** SHA-256 of the normalised E.164 phone: the anti-abuse key, never the number itself. */
export function freePlanPhoneKey(e164: string): string {
  return createHash('sha256').update(`phone:${e164}`).digest('hex')
}

export type PhoneVerificationResult = 'VERIFIED' | 'NOT_OWN_CONTACT' | 'INVALID_PHONE'

/**
 * Records the phone the AERA Telegram bot received for a linked AERA user. Telegram only vouches
 * for the number of the account that shares it, so a contact whose `user_id` is not the sender's
 * own Telegram id (someone else's card) is refused.
 */
export async function recordOwnerPhone(
  db: AeraDatabase,
  input: {
    userId: string
    senderTelegramUserId: string
    contactTelegramUserId: string | null
    phone: string
    at: Date
  },
): Promise<PhoneVerificationResult> {
  if (!input.contactTelegramUserId || input.contactTelegramUserId !== input.senderTelegramUserId)
    return 'NOT_OWN_CONTACT'
  const e164 = normalizeE164(input.phone)
  if (!e164) return 'INVALID_PHONE'
  const phoneKey = freePlanPhoneKey(e164)
  await db
    .insert(ownerPhoneVerifications)
    .values({
      userId: input.userId,
      phoneKey,
      telegramUserId: input.senderTelegramUserId,
      verifiedAt: input.at.toISOString(),
    })
    .onConflictDoUpdate({
      target: ownerPhoneVerifications.userId,
      set: {
        phoneKey,
        telegramUserId: input.senderTelegramUserId,
        verifiedAt: input.at.toISOString(),
      },
    })
  return 'VERIFIED'
}

export type FreePlanStatus = {
  /** The workspace is on the Free plan now. */
  free: boolean
  /** What the owner must do for Free, when that is the only thing missing. */
  step: 'VERIFY_PHONE' | null
}

/**
 * Whether an unpaid workspace is on the Free plan at `at`. The caller has already checked that
 * there is no active paid period. Free applies only:
 * - while a newer price list (2026-11 or 2026-12) is on sale — a deploy alone grants nothing;
 * - after the owner's 7×24h registration trial ended — Free never shortens or replaces the trial;
 * - to the owner's registration workspace, with a verified email and a verified phone, once per
 *   email and once per phone.
 *
 * The first time all hold, the grant is recorded and the workspace's external-integration limit
 * drops to 0. Sources already connected and all data stay; nothing is deleted. A paid plan sets
 * its own limits again on payment. Without a verified phone the trial stays frozen and the step
 * says so.
 */
export async function freePlanStatus(
  db: AeraDatabase,
  workspaceId: string,
  at: Date,
): Promise<FreePlanStatus> {
  const no = (step: FreePlanStatus['step'] = null): FreePlanStatus => ({ free: false, step })
  if (!(await newPriceListOnSale(db, at))) return no()
  const [held] = await db
    .select({ phoneKey: freePlanGrants.phoneKey })
    .from(freePlanGrants)
    .where(eq(freePlanGrants.workspaceId, workspaceId))
    .limit(1)
  if (held?.phoneKey) return { free: true, step: null }
  const [owner] = await db
    .select({
      userId: registrationTrials.userId,
      trialEndsAt: registrationTrials.trialEndsAt,
      email: users.email,
      verifiedAt: emailVerificationState.verifiedAt,
      phoneKey: ownerPhoneVerifications.phoneKey,
    })
    .from(registrationTrials)
    .innerJoin(users, eq(users.id, registrationTrials.userId))
    .leftJoin(emailVerificationState, eq(emailVerificationState.userId, users.id))
    .leftJoin(ownerPhoneVerifications, eq(ownerPhoneVerifications.userId, users.id))
    .where(eq(registrationTrials.workspaceId, workspaceId))
    .limit(1)
  if (!owner || !owner.verifiedAt) return no()
  if (Date.parse(owner.trialEndsAt) > at.getTime()) return no()
  if (!owner.phoneKey) return no('VERIFY_PHONE')
  const phoneKey = owner.phoneKey
  const emailKey = freePlanEmailKey(owner.email)
  const granted = await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(freePlanGrants)
      .values({
        emailKey,
        userId: owner.userId,
        workspaceId,
        phoneKey,
        grantedAt: at.toISOString(),
      })
      .onConflictDoNothing()
      .returning({ workspaceId: freePlanGrants.workspaceId })
    if (inserted.length === 0) return false
    await tx
      .update(workspaces)
      .set({ maxBusinessConnections: 0 })
      .where(
        and(
          eq(workspaces.id, workspaceId),
          ne(workspaces.maxBusinessConnections, OPERATOR_UNLIMITED),
        ),
      )
    return true
  })
  return { free: granted, step: null }
}

/** Whether an unpaid workspace is on the Free plan at `at` (see {@link freePlanStatus}). */
export async function freePlanApplies(
  db: AeraDatabase,
  workspaceId: string,
  at: Date,
): Promise<boolean> {
  return (await freePlanStatus(db, workspaceId, at)).free
}
