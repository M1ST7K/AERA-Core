import { randomUUID } from 'node:crypto'
import { PaymentConflictError } from '@aera/billing'
import { eq, sql } from 'drizzle-orm'
import {
  createPostgresDb,
  DrizzleBillingRepository,
  DrizzleWorkspaceLifecycleStore,
  migrateDatabaseUrl,
  plans,
  subscriptions,
  workspaces,
} from './index'

const databaseUrl = process.env.AERA_TEST_DATABASE_URL
if (!databaseUrl) throw new Error('AERA_TEST_DATABASE_URL must point at a disposable PostgreSQL database')

const connections = [createPostgresDb(databaseUrl), createPostgresDb(databaseUrl)]
const iterations = Number(process.env.AERA_WORKSPACE_LIFECYCLE_RACE_ITERATIONS ?? 40)
if (!Number.isInteger(iterations) || iterations < 1 || iterations > 500)
  throw new Error('AERA_WORKSPACE_LIFECYCLE_RACE_ITERATIONS must be an integer between 1 and 500')

try {
  // This probe owns the disposable CI database for its step.
  await connections[0]!.db.execute(sql`drop schema if exists public cascade`)
  await connections[0]!.db.execute(sql`drop schema if exists drizzle cascade`)
  await connections[0]!.db.execute(sql`create schema public`)
  await migrateDatabaseUrl(databaseUrl)

  await connections[0]!.db.insert(plans).values({
    id: 'plan_lifecycle_race',
    code: 'LIFECYCLE_RACE',
    name: 'Lifecycle Race',
    active: false,
  })

  let resumeWins = 0
  let deleteWins = 0

  for (let index = 0; index < iterations; index += 1) {
    const workspaceId = `ws_lifecycle_${index}_${randomUUID()}`
    const subscriptionId = `sub_lifecycle_${index}_${randomUUID()}`
    const createdAt = new Date(Date.UTC(2026, 9, 5, 15, 0, 0, index)).toISOString()

    await connections[0]!.db.insert(workspaces).values({
      id: workspaceId,
      name: `Lifecycle ${index}`,
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
      isDemo: false,
    })
    await connections[0]!.db.insert(subscriptions).values({
      id: subscriptionId,
      workspaceId,
      planId: 'plan_lifecycle_race',
      status: 'ACTIVE',
      currentPeriodStart: '2026-10-01T00:00:00.000Z',
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
      cancelAtPeriodEnd: true,
      providerCustomerId: `customer_${index}_${randomUUID()}`,
      providerSubscriptionId: `provider_${index}_${randomUUID()}`,
      providerStateUpdatedAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    })

    const resumeRepo = new DrizzleBillingRepository(connections[index % 2]!.db)
    const deleteStore = new DrizzleWorkspaceLifecycleStore(connections[(index + 1) % 2]!.db)
    const current = await resumeRepo.getSubscription(workspaceId)
    if (!current) throw new Error('Lifecycle race subscription was not seeded')

    const [resumed, deletion] = await Promise.all([
      (async () => {
        try {
          await resumeRepo.saveSubscription({
            ...current,
            cancelAtPeriodEnd: false,
            canceledAt: null,
            updatedAt: new Date(Date.parse(createdAt) + 1_000).toISOString(),
          })
          return resumeRepo.getSubscription(workspaceId)
        } catch (error) {
          if (error instanceof PaymentConflictError && error.code === 'WORKSPACE_INACTIVE') return null
          throw error
        }
      })(),
      deleteStore.deleteIfBillingSafe(workspaceId),
    ])

    const [workspace] = await connections[0]!.db
      .select({ status: workspaces.status })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1)
    const [subscription] = await connections[0]!.db
      .select({ cancelAtPeriodEnd: subscriptions.cancelAtPeriodEnd })
      .from(subscriptions)
      .where(eq(subscriptions.id, subscriptionId))
      .limit(1)

    if (!workspace || !subscription) throw new Error('Lifecycle race fixture disappeared')
    if (workspace.status === 'deleted') {
      deleteWins += 1
      if (deletion !== 'DELETED' || resumed !== null || !subscription.cancelAtPeriodEnd) {
        throw new Error(
          `Invalid delete winner: deletion=${deletion}, resumed=${resumed !== null}, cancel=${subscription.cancelAtPeriodEnd}`,
        )
      }
      continue
    }

    resumeWins += 1
    if (
      workspace.status !== 'active' ||
      deletion !== 'BILLING_ACTIVE' ||
      resumed === null ||
      subscription.cancelAtPeriodEnd
    ) {
      throw new Error(
        `Invalid resume winner: status=${workspace.status}, deletion=${deletion}, resumed=${resumed !== null}, cancel=${subscription.cancelAtPeriodEnd}`,
      )
    }
  }

  console.log(
    JSON.stringify({
      gate: 'workspace-delete-resume-postgres-race',
      result: 'passed',
      iterations,
      resumeWins,
      deleteWins,
      impossibleStateObserved: false,
    }),
  )
} finally {
  await Promise.all(connections.map(({ close }) => close()))
}
