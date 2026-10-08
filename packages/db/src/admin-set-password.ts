import { readFile } from 'node:fs/promises'
import { hashPassword, normalizeEmail } from '@aera/auth'
import postgres from 'postgres'

const emailArg = process.argv[2]?.trim()
const displayNameArg = process.argv[3]?.trim()

if (!emailArg) {
  console.error('Usage: pnpm --filter @aera/db admin:set-password -- <email> [display-name]')
  process.exit(2)
}

const databaseUrl = process.env.DATABASE_URL?.trim()
if (!databaseUrl) {
  console.error('DATABASE_URL is required')
  process.exit(2)
}

const password = (await readFile(0, 'utf8')).replace(/[\r\n]+$/, '')
if (password.length < 8 || password.length > 256) {
  console.error('Administrative password reset requires 8-256 characters')
  process.exit(2)
}

const email = normalizeEmail(emailArg)
const sql = postgres(databaseUrl, { max: 1 })

try {
  const users = await sql<{ id: string; email: string }[]>`
    select id, email
    from users
    where lower(email) = lower(${email})
    limit 1
  `
  const user = users[0]
  if (!user) {
    console.error('User not found')
    process.exitCode = 3
  } else {
    const passwordHash = await hashPassword(password)
    await sql.begin(async (tx) => {
      await tx`
        insert into password_credentials (user_id, password_hash, updated_at)
        values (${user.id}, ${passwordHash}, now())
        on conflict (user_id) do update
        set password_hash = excluded.password_hash,
            updated_at = excluded.updated_at
      `
      if (displayNameArg) {
        await tx`
          update users
          set display_name = ${displayNameArg.slice(0, 120)}
          where id = ${user.id}
        `
      }
      await tx`delete from auth_sessions where user_id = ${user.id}`
    })
    console.log(
      JSON.stringify({
        ok: true,
        userId: user.id,
        email: user.email,
        sessionsRevoked: true,
        displayNameUpdated: Boolean(displayNameArg),
      }),
    )
  }
} finally {
  await sql.end({ timeout: 5 })
}
