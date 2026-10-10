import { randomUUID } from 'node:crypto'
import { hashToken, type AuthUser } from '@aera/auth'
import { sql } from 'drizzle-orm'
import {
  createPostgresDb,
  DrizzleAuthStore,
  DrizzleDesktopAuthorizationRepository,
  migrateDatabaseUrl,
} from './index'

const databaseUrl = process.env.AERA_TEST_DATABASE_URL
if (!databaseUrl) throw new Error('AERA_TEST_DATABASE_URL must point at a disposable PostgreSQL database')

const AT = '2026-10-05T13:30:00.000Z'
const processes = [createPostgresDb(databaseUrl), createPostgresDb(databaseUrl)]

try {
  // This command is intentionally destructive and is only invoked against the disposable CI DB.
  await processes[0]!.db.execute(sql`drop schema if exists public cascade`)
  await processes[0]!.db.execute(sql`drop schema if exists drizzle cascade`)
  await processes[0]!.db.execute(sql`create schema public`)
  await migrateDatabaseUrl(databaseUrl)

  const user: AuthUser = {
    id: `usr_${randomUUID()}`,
    email: `pkce-race-${randomUUID()}@example.com`,
    displayName: 'PKCE Race',
    firstName: 'PKCE',
    lastName: 'Race',
    locale: 'ru-RU',
    timezone: 'Europe/Moscow',
    emailVerifiedAt: AT,
    status: 'ACTIVE',
    platformRole: 'USER',
    createdAt: AT,
    updatedAt: AT,
    disabledAt: null,
  }
  await new DrizzleAuthStore(processes[0]!.db).ensureUser(user)

  const repositories = processes.map(
    ({ db }) => new DrizzleDesktopAuthorizationRepository(db),
  )
  const code = `dac_${'r'.repeat(43)}`
  const record = {
    id: `dau_${randomUUID()}`,
    userId: user.id,
    codeHash: hashToken(code),
    codeChallenge: 'c'.repeat(43),
    redirectUri: 'http://127.0.0.1:49160/callback',
    createdAt: AT,
    expiresAt: '2026-10-05T13:32:00.000Z',
    usedAt: null,
  }
  await repositories[0]!.create(record)

  const attempts = await Promise.all(
    Array.from({ length: 40 }, (_, index) =>
      repositories[index % repositories.length]!.consume({
        codeHash: record.codeHash,
        codeChallenge: record.codeChallenge,
        redirectUri: record.redirectUri,
        at: '2026-10-05T13:30:30.000Z',
      }),
    ),
  )
  const winners = attempts.filter((result) => result !== null)
  if (winners.length !== 1 || winners[0]?.userId !== user.id) {
    throw new Error(`PKCE authorization-code race produced ${winners.length} winners`)
  }

  const mismatchCode = `dac_${'m'.repeat(43)}`
  const mismatchRecord = {
    ...record,
    id: `dau_${randomUUID()}`,
    codeHash: hashToken(mismatchCode),
    codeChallenge: 'd'.repeat(43),
    redirectUri: 'http://127.0.0.1:49161/callback',
  }
  await repositories[0]!.create(mismatchRecord)

  const wrong = await repositories[1]!.consume({
    codeHash: mismatchRecord.codeHash,
    codeChallenge: 'x'.repeat(43),
    redirectUri: mismatchRecord.redirectUri,
    at: '2026-10-05T13:30:30.000Z',
  })
  if (wrong !== null) throw new Error('Wrong PKCE challenge unexpectedly consumed the code')

  const valid = await repositories[0]!.consume({
    codeHash: mismatchRecord.codeHash,
    codeChallenge: mismatchRecord.codeChallenge,
    redirectUri: mismatchRecord.redirectUri,
    at: '2026-10-05T13:30:31.000Z',
  })
  if (valid?.userId !== user.id) {
    throw new Error('Mismatched PKCE attempt burned the valid authorization code')
  }

  console.log(
    JSON.stringify({
      gate: 'desktop-pkce-postgres-race',
      result: 'passed',
      attempts: attempts.length,
      winners: winners.length,
      mismatchDidNotBurnCode: true,
    }),
  )
} finally {
  await Promise.all(processes.map(({ close }) => close()))
}
