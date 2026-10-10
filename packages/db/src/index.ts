import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite'
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator'
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js'
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'
import * as desktopAuthSchema from './desktop-auth-schema'
import * as coreSchema from './schema'

export * from './schema'
export * from './desktop-auth-schema'
export * from './store'
export * from './lifecycle-tenant-store'
export * from './workspace-lifecycle-store'
export * from './auth-store'
export * from './desktop-auth-store'
export * from './billing-store'
export * from './entitlement-store'
export * from './payment-store'
export * from './notification-store'
export const schema = { ...coreSchema, ...desktopAuthSchema }

export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../migrations', import.meta.url))

export type PgliteDb = ReturnType<typeof drizzlePglite<typeof schema>>
export type PostgresDb = ReturnType<typeof drizzlePostgres<typeof schema>>

/** In-process Postgres for tests and local development without a database server. */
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
  const client = postgres(databaseUrl)
  return { db: drizzlePostgres(client, { schema }), close: () => client.end() }
}
