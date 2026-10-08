import { randomBytes } from 'node:crypto'
import { hashPassword } from '@aera/auth'
import postgres from 'postgres'

const email = process.argv[2]?.trim().toLowerCase()
const displayName = process.argv[3]?.trim() || 'AERA Owner'
const workspaceName = process.argv[4]?.trim() || 'AERA'

if (!email) {
  console.error('Usage: pnpm --filter @aera/db admin:bootstrap-account -- <email> [display-name] [workspace-name]')
  process.exit(2)
}

const databaseUrl = process.env.DATABASE_URL?.trim()
if (!databaseUrl) {
  console.error('DATABASE_URL is required')
  process.exit(2)
}

const password = `${randomBytes(18).toString('base64url')}!9a`
const passwordHash = await hashPassword(password)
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
    await sql.begin(async (tx) => {
      await tx`
        insert into password_credentials (user_id, password_hash, updated_at)
        values (${user.id}, ${passwordHash}, now())
        on conflict (user_id) do update
        set password_hash = excluded.password_hash,
            updated_at = excluded.updated_at
      `
      await tx`
        update users
        set display_name = ${displayName.slice(0, 120)}
        where id = ${user.id}
      `
      await tx`
        update workspaces
        set name = ${workspaceName.slice(0, 120)}
        where id in (
          select workspace_id
          from workspace_memberships
          where user_id = ${user.id} and role = 'owner'
        )
      `
      await tx`delete from auth_sessions where user_id = ${user.id}`
    })

    let loginVerified = false
    try {
      const response = await fetch('http://127.0.0.1:8787/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-aera-client': 'admin-bootstrap-check' },
        body: JSON.stringify({ email: user.email, password }),
        signal: AbortSignal.timeout(15_000),
      })
      const body = (await response.json().catch(() => ({}))) as {
        accessToken?: string
        refreshToken?: string
      }
      loginVerified = response.ok && Boolean(body.accessToken && body.refreshToken)
      if (loginVerified) {
        await fetch('http://127.0.0.1:8787/v1/auth/logout', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${body.accessToken}`,
            'x-aera-client': 'admin-bootstrap-check',
          },
          body: JSON.stringify({ refreshToken: body.refreshToken }),
          signal: AbortSignal.timeout(15_000),
        }).catch(() => undefined)
      }
    } catch {
      loginVerified = false
    }

    console.log(
      JSON.stringify({
        ok: true,
        email: user.email,
        displayName: displayName.slice(0, 120),
        workspaceName: workspaceName.slice(0, 120),
        password,
        loginVerified,
        priorSessionsRevoked: true,
      }),
    )
  }
} finally {
  await sql.end({ timeout: 5 })
}
