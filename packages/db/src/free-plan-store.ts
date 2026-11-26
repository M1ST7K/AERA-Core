import { createHash } from 'node:crypto'
import { OPERATOR_UNLIMITED } from '@aera/domain'
import { and, eq, gt, isNull, lte, ne, or } from 'drizzle-orm'

import { emailVerificationState } from './auth-schema'
import { planPrices } from './billing-schema'
import { freePlanGrants, registrationTrials } from './onboarding-schema'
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
 * Whether an unpaid workspace is on the Free plan at `at`. The caller has already checked that
 * there is no active paid period. Free applies only:
 * - while a newer price list (2026-11 or 2026-12) is on sale — a deploy alone grants nothing;
 * - after the owner's 7×24h registration trial ended — Free never shortens or replaces the trial;
 * - to the owner's registration workspace, with a verified email, once per email.
 *
 * The first time all hold, the grant is recorded (one row per email, user and workspace) and the
 * workspace's external-source limit drops to 0. Sources already connected and all data stay;
 * nothing is deleted. A paid plan sets its own limits again on payment.
 */
export async function freePlanApplies(
  db: AeraDatabase,
  workspaceId: string,
  at: Date,
): Promise<boolean> {
  const [held] = await db
    .select({ workspaceId: freePlanGrants.workspaceId })
    .from(freePlanGrants)
    .where(eq(freePlanGrants.workspaceId, workspaceId))
    .limit(1)
  if (!(await newPriceListOnSale(db, at))) return false
  if (held) return true
  const [owner] = await db
    .select({
      userId: registrationTrials.userId,
      trialEndsAt: registrationTrials.trialEndsAt,
      email: users.email,
      verifiedAt: emailVerificationState.verifiedAt,
    })
    .from(registrationTrials)
    .innerJoin(users, eq(users.id, registrationTrials.userId))
    .leftJoin(emailVerificationState, eq(emailVerificationState.userId, users.id))
    .where(eq(registrationTrials.workspaceId, workspaceId))
    .limit(1)
  if (!owner || !owner.verifiedAt) return false
  if (Date.parse(owner.trialEndsAt) > at.getTime()) return false
  const emailKey = freePlanEmailKey(owner.email)
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(freePlanGrants)
      .values({ emailKey, userId: owner.userId, workspaceId, grantedAt: at.toISOString() })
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
}
