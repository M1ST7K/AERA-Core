import { activateRepricedCatalog, createPostgresDb } from './index'

// Operator command, never part of a deploy. Starting the 2026-12 prices changes the public offer,
// so it needs the owner's explicit decision and the moment written out in full.
const databaseUrl = process.env['DATABASE_URL']
const activeFrom = process.env['CATALOG_2026_12_ACTIVE_FROM']
if (!databaseUrl || !activeFrom || process.env['CATALOG_2026_12_OWNER_APPROVED'] !== 'yes') {
  process.stderr.write(
    'Set DATABASE_URL, CATALOG_2026_12_ACTIVE_FROM (ISO time) and CATALOG_2026_12_OWNER_APPROVED=yes\n',
  )
  process.exit(2)
}
const { db, close } = createPostgresDb(databaseUrl)
try {
  const result = await activateRepricedCatalog(db, activeFrom)
  process.stdout.write(`${JSON.stringify(result)}\n`)
} finally {
  await close()
}
