import { randomUUID } from 'node:crypto'
import { MVP_ENTITLEMENTS, registrationTrialEndsAt } from '@aera/domain'
import { eq } from 'drizzle-orm'
import { subscriptions } from './billing-schema'
import { registrationTrials, workspaceOnboarding } from './onboarding-schema'
import * as s from './schema'
import type { AeraDatabase } from './store'

function trialWindow(startedAt: string): { startedAt: string; endsAt: string } {
  return {
    startedAt,
    endsAt: registrationTrialEndsAt(new Date(startedAt)).toISOString(),
  }
}

/** Inserts the first owner workspace + immutable registration trial + TRIALING subscription. */
export async function insertRegistrationTrialGrant(
  tx: AeraDatabase,
  input: {
    userId: string
    displayName: string
    startedAt: string
    workspaceId?: string
  },
): Promise<{ workspaceId: string; startedAt: string; endsAt: string }> {
  const workspaceId = input.workspaceId ?? `ws_${randomUUID()}`
  const { startedAt, endsAt } = trialWindow(input.startedAt)
  await tx.insert(s.workspaces).values({
    id: workspaceId,
    name: input.displayName,
    status: 'active',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
    isDemo: false,
    ...MVP_ENTITLEMENTS,
  })
  await tx.insert(s.workspaceMemberships).values({
    id: `mem_${randomUUID()}`,
    workspaceId,
    userId: input.userId,
    role: 'owner',
    status: 'active',
    invitedAt: null,
    joinedAt: startedAt,
    createdAt: startedAt,
  })
  await tx.insert(registrationTrials).values({
    userId: input.userId,
    workspaceId,
    trialStartedAt: startedAt,
    trialEndsAt: endsAt,
    createdAt: startedAt,
  })
  await tx.insert(subscriptions).values({
    id: `sub_trial_${workspaceId}`,
    workspaceId,
    planId: null,
    status: 'TRIALING',
    trialStart: startedAt,
    trialEnd: endsAt,
    createdAt: startedAt,
    updatedAt: startedAt,
  })
  return { workspaceId, startedAt, endsAt }
}

/** Extra owner workspaces inherit the same clock; they never get a second 7×24h grant. */
export async function inheritRegistrationTrial(
  tx: AeraDatabase,
  input: { workspaceId: string; ownerUserId: string; at: string },
): Promise<void> {
  const [grant] = await tx
    .select()
    .from(registrationTrials)
    .where(eq(registrationTrials.userId, input.ownerUserId))
    .limit(1)
  if (!grant) return
  const live = Date.parse(grant.trialEndsAt) > Date.parse(input.at)
  await tx
    .insert(subscriptions)
    .values({
      id: `sub_trial_${input.workspaceId}`,
      workspaceId: input.workspaceId,
      planId: null,
      status: live ? 'TRIALING' : 'EXPIRED',
      trialStart: grant.trialStartedAt,
      trialEnd: grant.trialEndsAt,
      createdAt: input.at,
      updatedAt: input.at,
    })
    .onConflictDoNothing({ target: subscriptions.workspaceId })
}

export async function registrationTrialEndsAtForWorkspace(
  db: AeraDatabase,
  workspaceId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ trialEndsAt: registrationTrials.trialEndsAt })
    .from(workspaceOnboarding)
    .innerJoin(registrationTrials, eq(registrationTrials.userId, workspaceOnboarding.granteeUserId))
    .where(eq(workspaceOnboarding.workspaceId, workspaceId))
    .limit(1)
  return row ? new Date(row.trialEndsAt).toISOString() : null
}
