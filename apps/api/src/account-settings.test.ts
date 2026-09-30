import { MemoryAuthDelivery } from '@aera/auth'
import type {
  AuthSessionDto,
  BillingSummaryDto,
  TeamDto,
  UserDto,
  WorkspaceInviteCreatedDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { MemoryWorkspaceInvitationDelivery } from './team-delivery'

describe('account settings HTTP', () => {
  it('keeps profile, company, billing and team flows server-authoritative', async () => {
    const authDelivery = new MemoryAuthDelivery()
    const teamDelivery = new MemoryWorkspaceInvitationDelivery()
    const boot = await bootstrapDemoApi({
      corsOrigins: [],
      authDelivery,
      teamDelivery,
    })

    const ownerSession = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const ownerHeaders = {
      authorization: `Bearer ${ownerSession.accessToken}`,
      'content-type': 'application/json',
    }

    const memberRegistration = await boot.auth.register(
      {
        email: 'team-member@example.com',
        password: 'member password long enough',
        firstName: 'Member',
      },
      'team-test',
    )
    await boot.auth.verifyEmail(authDelivery.verification.at(-1)!.token, 'team-test')

    const profileResponse = await boot.app.request('/v1/me/profile', {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${memberRegistration.session.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        firstName: 'Updated',
        lastName: 'Member',
        locale: 'en-US',
        timezone: 'Europe/Helsinki',
      }),
    })
    expect(profileResponse.status).toBe(200)
    expect((await profileResponse.json()) as UserDto).toMatchObject({
      email: 'team-member@example.com',
      displayName: 'Updated Member',
      locale: 'en-US',
      timezone: 'Europe/Helsinki',
    })

    const companyResponse = await boot.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}`, {
      method: 'PATCH',
      headers: ownerHeaders,
      body: JSON.stringify({
        name: 'AERA Demo Helsinki',
        baseCurrency: 'EUR',
        timezone: 'Europe/Helsinki',
        locale: 'fi-FI',
      }),
    })
    expect(companyResponse.status).toBe(200)
    expect((await companyResponse.json()) as WorkspaceSummaryDto).toMatchObject({
      name: 'AERA Demo Helsinki',
      baseCurrency: 'EUR',
      timezone: 'Europe/Helsinki',
      locale: 'fi-FI',
    })

    const billingResponse = await boot.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/billing`,
      { headers: ownerHeaders },
    )
    expect(billingResponse.status).toBe(200)
    const billing = (await billingResponse.json()) as BillingSummaryDto
    expect(billing).toMatchObject({
      currentPlan: null,
      currentPrice: null,
      paymentMethod: null,
      providerConfigured: false,
      pendingChange: null,
      crm: { included: 0, purchasedTotal: 0, extraPurchased: 0 },
    })
    expect(billing.crm.used).toBeGreaterThanOrEqual(0)

    const recipients = [
      'team-member@example.com',
      'pending-two@example.com',
      'pending-three@example.com',
      'pending-four@example.com',
    ]
    let firstInvite: WorkspaceInviteCreatedDto | null = null
    for (const email of recipients) {
      const response = await boot.app.request(
        `/v1/workspaces/${DEMO_WORKSPACE_ID}/team/invites`,
        {
          method: 'POST',
          headers: ownerHeaders,
          body: JSON.stringify({ email, role: 'member' }),
        },
      )
      expect(response.status).toBe(201)
      const invite = (await response.json()) as WorkspaceInviteCreatedDto
      expect(invite.delivery).toBe('sent')
      firstInvite ??= invite
    }
    expect(teamDelivery.invitations).toHaveLength(4)
    expect(firstInvite?.invite.email).toBe('team-member@example.com')

    const overLimit = await boot.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/team/invites`,
      {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ email: 'too-many@example.com', role: 'member' }),
      },
    )
    expect(overLimit.status).toBe(409)
    expect(await overLimit.json()).toMatchObject({
      error: { code: 'LIMIT_EXCEEDED' },
    })

    const accepted = await boot.app.request('/v1/me/invites/accept', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${memberRegistration.session.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ token: teamDelivery.invitations[0]!.token }),
    })
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toMatchObject({
      workspaceId: DEMO_WORKSPACE_ID,
      role: 'member',
    })

    const teamResponse = await boot.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/team`,
      { headers: ownerHeaders },
    )
    expect(teamResponse.status).toBe(200)
    const team = (await teamResponse.json()) as TeamDto
    expect(team.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userId: memberRegistration.user.id,
          email: 'team-member@example.com',
          role: 'member',
          status: 'active',
        }),
      ]),
    )
    expect(team.invites).toHaveLength(3)

    const stillFull = await boot.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/team/invites`,
      {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ email: 'still-full@example.com', role: 'admin' }),
      },
    )
    expect(stillFull.status).toBe(409)
    expect(await stillFull.json()).toMatchObject({
      error: { code: 'LIMIT_EXCEEDED' },
    })

    const promoted = await boot.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/team/members/${memberRegistration.user.id}`,
      {
        method: 'PATCH',
        headers: ownerHeaders,
        body: JSON.stringify({ role: 'admin' }),
      },
    )
    expect(promoted.status).toBe(200)
    expect(await promoted.json()).toMatchObject({
      userId: memberRegistration.user.id,
      role: 'admin',
      status: 'active',
    })

    const adminCannotInviteAdmin = await boot.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/team/invites`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${memberRegistration.session.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ email: 'forbidden-admin@example.com', role: 'admin' }),
      },
    )
    expect(adminCannotInviteAdmin.status).toBe(403)

    const suspended = await boot.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/team/members/${memberRegistration.user.id}`,
      {
        method: 'PATCH',
        headers: ownerHeaders,
        body: JSON.stringify({ status: 'suspended' }),
      },
    )
    expect(suspended.status).toBe(200)
    expect(await suspended.json()).toMatchObject({ role: 'admin', status: 'suspended' })
    expect(
      (
        await boot.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/team`, {
          headers: {
            authorization: `Bearer ${memberRegistration.session.accessToken}`,
          },
        })
      ).status,
    ).toBe(404)

    const ownerImmutable = await boot.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/team/members/user_demo_owner`,
      {
        method: 'PATCH',
        headers: ownerHeaders,
        body: JSON.stringify({ role: 'member' }),
      },
    )
    expect(ownerImmutable.status).toBe(409)
    expect(await ownerImmutable.json()).toMatchObject({
      error: { code: 'SELF_MEMBERSHIP_CHANGE_FORBIDDEN' },
    })

    const removed = await boot.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/team/members/${memberRegistration.user.id}`,
      { method: 'DELETE', headers: ownerHeaders },
    )
    expect(removed.status).toBe(204)
    const afterRemoval = (await (
      await boot.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/team`, {
        headers: ownerHeaders,
      })
    ).json()) as TeamDto
    expect(afterRemoval.members.some((member) => member.userId === memberRegistration.user.id)).toBe(
      false,
    )
  })
})
