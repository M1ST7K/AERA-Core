import { createPgliteDb, migrateDatabaseUrl } from './index'

const databaseUrl = process.env['DATABASE_URL']

if (databaseUrl) {
  await migrateDatabaseUrl(databaseUrl)
  process.stdout.write('Migrations applied to DATABASE_URL\n')
} else {
  const { close } = await createPgliteDb(process.env['AERA_PGLITE_DIR'] ?? '.pglite')
  await close()
  process.stdout.write('DATABASE_URL not set; migrations applied to local PGlite store\n')
}
