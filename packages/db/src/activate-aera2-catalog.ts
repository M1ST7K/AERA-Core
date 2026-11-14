import { activateAera2Catalog, createPostgresDb } from './index'

// Operator command, never part of a deploy. Starting AERA 2.0 prices changes the public offer,
// so it needs the owner's explicit decision and the moment written out in full.
const databaseUrl = process.env['DATABASE_URL']
const activeFrom = process.env['AERA2_CATALOG_ACTIVE_FROM']
if (!databaseUrl || !activeFrom || process.env['AERA2_CATALOG_OWNER_APPROVED'] !== 'yes') {
  process.stderr.write(
    'Set DATABASE_URL, AERA2_CATALOG_ACTIVE_FROM (ISO time) and AERA2_CATALOG_OWNER_APPROVED=yes\n',
  )
  process.exit(2)
}
const { db, close } = createPostgresDb(databaseUrl)
try {
  const result = await activateAera2Catalog(db, activeFrom)
  process.stdout.write(`${JSON.stringify(result)}\n`)
} finally {
  await close()
}
