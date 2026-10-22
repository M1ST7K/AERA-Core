import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import type { LoginAlertEmail } from './login-alerts'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let ownerToken: string
let sent: LoginAlertEmail[]
let failDelivery: boolean
let clock: Date

const headers = (token: string) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
})

beforeEach(async () => {
  sent = []
  failDelivery = false
  clock = new Date('2026-10-22T12:00:00.000Z')
  ctx = await bootstrapDemoApi({
    now: () => clock,
    localVerificationUrl: 'https://aera.example/verify',
    inviteTransport: async (email) => {
      if (failDelivery) throw new Error('mailbox down')
      sent.push(email)
    },
  })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  ownerToken = ((await session.json()) as AuthSessionDto).accessToken
})

function invite(email: string, role: 'admin' | 'member' = 'member') {
  return ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, {
    method: 'POST',
    headers: headers(ownerToken),
    body: JSON.stringify({ email, role }),
  })
}

async function team() {
  const response = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, {
    headers: headers(ownerToken),
  })
  return (await response.json()) as {
    members: { email: string; role: string }[]
    invites: { inviteId: string; email: string; role: string }[]
    seats: { used: number; pending: number; max: number }
  }
}

/** The raw token exists only in the email; tests read it from there, as a person would. */
function lastToken(): string {
  const link = /https:\/\/aera\.example\/invite\?token=(\S+)/.exec(sent.at(-1)?.text ?? '')
  if (!link?.[1]) throw new Error('no invite link sent')
  return decodeURIComponent(link[1])
}

async function signUp(id: string, email: string) {
  const at = clock.toISOString()
  await ctx.auth.store.ensureUser({
    id,
    email,
    displayName: id,
    createdAt: at,
    emailVerifiedAt: at,
  })
  return (await ctx.auth.issueSession(id, 'test')).accessToken
}

function accept(token: string, inviteToken: string) {
  return ctx.app.request('/v1/invites/accept', {
    method: 'POST',
    headers: headers(token),
    body: JSON.stringify({ token: inviteToken }),
  })
}

describe('workspace invites by email', () => {
  it('invites someone without an account, holds a seat and lets them join after sign-up', async () => {
    const response = await invite('New.Person@Example.com', 'admin')
    expect(response.status).toBe(202)
    expect(await response.json()).toMatchObject({
      invite: { email: 'new.person@example.com', role: 'admin', status: 'invited' },
      resent: false,
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ to: 'new.person@example.com' })
    expect(sent[0]!.subject).toContain('Северный Свет')
    expect(await team()).toMatchObject({
      invites: [{ email: 'new.person@example.com', role: 'admin' }],
      seats: { used: 1, pending: 1 },
    })

    const personToken = await signUp('usr_invited', 'new.person@example.com')
    const joined = await accept(personToken, lastToken())
    expect(joined.status).toBe(200)
    expect(await joined.json()).toMatchObject({ workspaceId: DEMO_WORKSPACE_ID, role: 'admin' })
    expect(await team()).toMatchObject({ invites: [], seats: { used: 2, pending: 0 } })
    // A link works once.
    expect((await accept(personToken, lastToken())).status).toBe(404)
  })

  it('only the invited address can accept, and a wrong token reveals nothing', async () => {
    await invite('owner-of-link@example.com')
    const strangerToken = await signUp('usr_stranger', 'stranger@example.com')
    const mismatch = await accept(strangerToken, lastToken())
    expect(mismatch.status).toBe(403)
    expect(await mismatch.json()).toMatchObject({ error: { code: 'INVITE_EMAIL_MISMATCH' } })
    const unknown = await accept(strangerToken, 'not-a-real-token')
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toMatchObject({ error: { code: 'INVITE_INVALID' } })
  })

  it('a repeated invite re-sends a fresh link and keeps one seat; the old link stops working', async () => {
    await invite('twice@example.com')
    const first = lastToken()
    const again = await invite('twice@example.com')
    expect(again.status).toBe(202)
    expect(await again.json()).toMatchObject({ resent: true })
    expect(sent).toHaveLength(2)
    expect((await team()).seats.pending).toBe(1)
    const personToken = await signUp('usr_twice', 'twice@example.com')
    expect((await accept(personToken, first)).status).toBe(404)
    expect((await accept(personToken, lastToken())).status).toBe(200)
  })

  it('revoked and expired invites free their seat and cannot be accepted', async () => {
    await invite('revoked@example.com')
    const revokedLink = lastToken()
    const { invites } = await team()
    const revoke = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/invites/${invites[0]!.inviteId}`,
      { method: 'DELETE', headers: headers(ownerToken) },
    )
    expect(revoke.status).toBe(204)
    expect((await team()).seats.pending).toBe(0)
    const revokedToken = await signUp('usr_revoked', 'revoked@example.com')
    expect((await accept(revokedToken, revokedLink)).status).toBe(404)

    await invite('late@example.com')
    const lateLink = lastToken()
    clock = new Date(clock.getTime() + 8 * 24 * 60 * 60 * 1000)
    const fresh = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    ownerToken = ((await fresh.json()) as AuthSessionDto).accessToken
    expect((await team()).seats.pending).toBe(0)
    const lateToken = await signUp('usr_late', 'late@example.com')
    expect((await accept(lateToken, lateLink)).status).toBe(404)
  })

  it('pending invites count toward the seat limit, and a failed email holds no seat', async () => {
    for (let index = 1; index <= 4; index += 1)
      expect((await invite(`seat${index}@example.com`)).status).toBe(202)
    const full = await invite('seat5@example.com')
    expect(full.status).toBe(409)
    expect(await full.json()).toMatchObject({ error: { code: 'ENTITLEMENT_EXCEEDED' } })

    const { invites } = await team()
    await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/invites/${invites[0]!.inviteId}`, {
      method: 'DELETE',
      headers: headers(ownerToken),
    })
    failDelivery = true
    const failed = await invite('seat5@example.com')
    expect(failed.status).toBe(502)
    expect(await failed.json()).toMatchObject({ error: { code: 'INVITE_DELIVERY_FAILED' } })
    expect((await team()).seats).toMatchObject({ used: 1, pending: 3 })
  })

  it('the link names its workspace and resolves only there', async () => {
    await invite('scoped@example.com')
    const link = lastToken()
    expect(link.startsWith(`${DEMO_WORKSPACE_ID}.`)).toBe(true)
    const personToken = await signUp('usr_scoped', 'scoped@example.com')
    const secret = link.slice(DEMO_WORKSPACE_ID.length)
    expect((await accept(personToken, `ws_other${secret}`)).status).toBe(404)
    expect((await accept(personToken, secret.slice(1))).status).toBe(404)
    expect((await accept(personToken, link)).status).toBe(200)
  })

  it('adding an invitee who already registered takes the invite seat and closes the invite', async () => {
    await invite('early@example.com')
    for (let index = 1; index <= 3; index += 1) await invite(`hold${index}@example.com`)
    await signUp('usr_early', 'early@example.com')
    const added = await invite('early@example.com')
    expect(added.status).toBe(201)
    const after = await team()
    expect(after.seats).toMatchObject({ used: 2, pending: 3 })
    expect(after.invites.map((item) => item.email)).not.toContain('early@example.com')
  })

  it('sends no invite to an address that registration would refuse or a disabled account owns', async () => {
    const short = await invite('person@example.c')
    expect(short.status).toBe(400)
    expect(await short.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } })
    const at = clock.toISOString()
    await ctx.auth.store.ensureUser({
      id: 'usr_disabled',
      email: 'gone@example.com',
      displayName: 'gone',
      createdAt: at,
      emailVerifiedAt: at,
      disabledAt: at,
    })
    const disabled = await invite('gone@example.com')
    expect(disabled.status).toBe(404)
    expect(await disabled.json()).toMatchObject({ error: { code: 'USER_NOT_FOUND' } })
    expect(sent).toHaveLength(0)
  })

  it('caps repeated sends to one address', async () => {
    for (let index = 1; index <= 3; index += 1)
      expect((await invite('spam@example.com')).status).toBe(202)
    const capped = await invite('spam@example.com')
    expect(capped.status).toBe(429)
    expect(await capped.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } })
    expect(sent).toHaveLength(3)
  })
})
