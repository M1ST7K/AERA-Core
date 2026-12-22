import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite'
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator'
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js'
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'
import * as authSchema from './auth-schema'
import * as billingSchema from './billing-schema'
import * as salesSchema from './sales-schema'
import * as coreSchema from './schema'
import * as automationSchema from './automation-schema'
import * as workSchema from './work-schema'
import * as crmSchema from './crm-schema'
import * as accessSchema from './access-schema'
import * as serviceSchema from './service-schema'
import * as notificationSchema from './notification-schema'
import * as onboardingSchema from './onboarding-schema'
import * as telegramSchema from './telegram-schema'
import * as maxSchema from './max-schema'
import * as clientRiskSchema from './client-risk-schema'
import * as inboxSchema from './inbox-schema'
import * as mailSchema from './mail-schema'
import * as telephonySchema from './telephony-schema'
import * as sellerSchema from './seller-schema'
import * as planSchema from './plan-schema'
import * as calendarSchema from './calendar-schema'
import * as sequenceSchema from './sequence-schema'

export * from './schema'
export * from './sales-schema'
export * from './auth-schema'
export * from './telegram-schema'
export * from './max-schema'
export * from './onboarding-schema'
export * from './billing-schema'
export * from './automation-schema'
export * from './work-schema'
export * from './automation-repository'
export * from './automation-service'
export * from './notification-schema'
export * from './notification-store'
export * from './store'
export * from './auth-store'
export * from './quick-access-store'
export { DrizzleProfileDirectory, type DrizzleProfileUser } from './team-store'
export {
  ClientRiskTeamDrizzleTenantStore,
  ClientRiskTeamDrizzleTenantStore as TeamDrizzleTenantStore,
} from './client-risk-tenant-store'
export * from './telegram-store'
export * from './telegram-delivery-store'
export * from './max-store'
export * from './onboarding-store'
export * from './grant-registration-trial'
export * from './billing-store'
export * from './billing-lifecycle-store'
export * from './billing-reader'
export * from './free-plan-store'
export * from './billing-catalog-activation'
export * from './ai-spend-store'
export * from './free-access-store'
export * from './insight-store'
export * from './ask-aera-history-store'
export * from './ask-field-read-store'
export * from './ask-moysklad-native-store'
export * from './ask-source-native-store'
export * from './native-records-store'
export * from './report-subscription-store'
export * from './commerce-store'
export * from './commerce-book-schema'
export * from './commerce-book-store'
export * from './crm-schema'
export * from './crm-store'
export * from './crm-records-bridge'
export * from './access-schema'
export * from './access-store'
export * from './api-key-store'
export * from './mcp-pii-store'
export * from './mcp-oauth-store'
export * from './external-write-store'
export * from './not-duplicate-decisions'
export * from './fiscal-evidence-store'
export * from './moysklad-read-store'
export * from './moysklad-vendor-store'
export * from './bitrix24-install-store'
export * from './service-schema'
export * from './service-store'
export * from './service-kb-store'
export * from './client-risk-schema'
export * from './client-risk-settings-store'
export * from './client-risk-episode-store'
export * from './inbox-schema'
export * from './inbox-store'
export * from './mail-schema'
export * from './mail-store'
export * from './telephony-schema'
export * from './telephony-store'
export * from './seller-schema'
export * from './seller-store'
export * from './plan-schema'
export * from './plan-store'
export * from './calendar-schema'
export * from './calendar-store'
export * from './calendar-sync-store'
export * from './sequence-schema'
export * from './sequence-store'
export const schema = {
  ...coreSchema,
  ...salesSchema,
  ...authSchema,
  ...telegramSchema,
  ...maxSchema,
  ...onboardingSchema,
  ...billingSchema,
  ...notificationSchema,
  ...automationSchema,
  ...workSchema,
  ...crmSchema,
  ...accessSchema,
  ...serviceSchema,
  ...clientRiskSchema,
  ...inboxSchema,
  ...mailSchema,
  ...telephonySchema,
  ...sellerSchema,
  ...planSchema,
  ...calendarSchema,
  ...sequenceSchema,
}

export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../migrations', import.meta.url))

export type PgliteDb = ReturnType<typeof drizzlePglite<typeof schema>>
export type PostgresDb = ReturnType<typeof drizzlePostgres<typeof schema>>

export async function createPgliteDb(
  dataDir?: string,
): Promise<{ db: PgliteDb; close: () => Promise<void> }> {
  const client = dataDir === undefined ? new PGlite() : new PGlite(dataDir)
  const db = drizzlePglite(client, { schema })
  await migratePglite(db, { migrationsFolder: MIGRATIONS_FOLDER })
  return { db, close: () => client.close() }
}

export async function migrateDatabaseUrl(databaseUrl: string): Promise<void> {
  const client = postgres(databaseUrl, { max: 1 })
  try {
    await migratePostgres(drizzlePostgres(client, { schema }), {
      migrationsFolder: MIGRATIONS_FOLDER,
    })
  } finally {
    await client.end()
  }
}

export function createPostgresDb(databaseUrl: string): {
  db: PostgresDb
  close: () => Promise<void>
} {
  const client = postgres(databaseUrl, {
    max: 20,
    idle_timeout: 30,
    max_lifetime: 1800,
    connect_timeout: 10,
  })
  return { db: drizzlePostgres(client, { schema }), close: () => client.end() }
}
