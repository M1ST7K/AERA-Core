import {
  AuthService,
  hashToken,
  MemoryAuthDelivery,
  PasswordIdentityProvider,
} from '@aera/auth'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { WorkspaceNotFoundError } from '@aera/ingestion'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DrizzleAuthStore } from './auth-store'
import { createPgliteDb, type PgliteDb } from './index'
import { DrizzleTenantStore } from './store'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
let pg: { db: PgliteDb; close: () => Promise<void> }

beforeAll(async () => {
  pg = await createPgliteDb()
}, 60_000)

afterAll(async () => {
  await pg.close()
})

describe('account settings persistence', () => {
  it('persists profile/security lifecycle and hash-only team invitations', async () => {
    let now = new Date('2026-09-30T09:00:00.000Z')
    const delivery = new MemoryAuthDelivery()
    const authStore = new DrizzleAuthStore(pg.db)
    const auth = new AuthService(
      new PasswordIdentityProvider(authStore, { now: () => now, scrypt: FAST }),
      authStore,
      {
        now: () => now,
        registrationOpen: true,
        delivery,
      },
    )

    const ownerRegistration = await auth.register(
      {
        email: 'owner-settings@example.com',
        password: 'owner password long enough',
        firstName: 'Owner',
      },
      'desktop-owner',
    )
    await auth.verifyEmail(delivery.verification.at(-1)!.token, 'web')

    const profile = await auth.updateProfile(
      ownerRegistration.user.id,
      {
        firstName: 'Max',
        lastName: 'Owner',
        locale: 'ru-RU',
        timezone: 'Europe/Helsinki',
      },
      'desktop-owner',
    )
    expect(profile).toMatchObject({
      displayName: 'Max Owner',
      locale: 'ru-RU',
      timezone: 'Europe/Helsinki',
    })

    await auth.requestEmailChange(
      ownerRegistration.user.id,
      'owner-new@example.com',
      'desktop-owner',
    )
    const emailToken = delivery.emailChange.at(-1)!.token
    now = new Date('2026-09-30T09:05:00.000Z')
    const changed = await auth.confirmEmailChange(emailToken, 'web')
    expect(changed.email).toBe('owner-new@example.com')
    await expect(auth.resolveAccess(ownerRegistration.session.accessToken)).rejects.toMatchObject({
      code: 'SESSION_REVOKED',
    })

    const current = await auth.login(
      { email: 'owner-new@example.com', password: 'owner password long enough' },
      'desktop-current',
    )
    const other = await auth.login(
      { email: 'owner-new@example.com', password: 'owner password long enough' },
      'desktop-other',
    )
    await auth.changePassword(
      changed.id,
      current.session.sessionId,
      'owner password long enough',
      'replacement password long enough',
      'desktop-current',
    )
    expect((await auth.resolveAccess(current.session.accessToken)).userId).toBe(changed.id)
    await expect(auth.resolveAccess(other.session.accessToken)).rejects.toMatchObject({
      code: 'SESSION_REVOKED',
    })

    const memberRegistration = await auth.register(
      {
        email: 'member-settings@example.com',
        password: 'member password long enough',
        firstName: 'Member',
      },
      'desktop-member',
    )
    await auth.verifyEmail(delivery.verification.at(-1)!.token, 'web')

    const tenants = new DrizzleTenantStore(pg.db)
    await tenants.createOwnedWorkspace(
      {
        id: 'settings_ws',
        name: 'Settings Workspace',
        status: 'active',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
        expectedBusinessSources: 1,
      },
      changed.id,
    )

    const inviteToken = 'ait_plaintext_must_not_be_stored'
    const inviteInput = {
      id: 'winv_settings',
      workspaceId: 'settings_ws',
      email: memberRegistration.user.email,
      role: 'member' as const,
      tokenHash: hashToken(inviteToken),
      expiresAt: '2026-10-07T09:00:00.000Z',
      acceptedAt: null,
      revokedAt: null,
      createdBy: changed.id,
      createdAt: '2026-09-30T09:10:00.000Z',
    }
    expect((await tenants.claimWorkspaceInvite(inviteInput, 5)).outcome).toBe('CREATED')
    const duplicate = await tenants.claimWorkspaceInvite(
      {
        ...inviteInput,
        id: 'winv_settings_duplicate',
        tokenHash: hashToken('different-token'),
      },
      5,
    )
    expect(duplicate).toMatchObject({
      outcome: 'REPLACED',
      invite: { id: 'winv_settings' },
    })

    const accepted = await tenants.acceptWorkspaceInvite({
      tokenHash: hashToken(inviteToken),
      userId: memberRegistration.user.id,
      email: memberRegistration.user.email,
      at: '2026-09-30T09:15:00.000Z',
      maxMembers: 5,
    })
    expect(accepted).toMatchObject({
      outcome: 'ACCEPTED',
      invite: {
        id: 'winv_settings',
        workspaceId: 'settings_ws',
        role: 'member',
      },
      membership: {
        workspaceId: 'settings_ws',
        userId: memberRegistration.user.id,
        role: 'member',
        status: 'active',
      },
    })
    expect(await tenants.listWorkspaceMemberships('settings_ws')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: changed.id, role: 'owner', status: 'active' }),
        expect.objectContaining({
          userId: memberRegistration.user.id,
          role: 'member',
          status: 'active',
        }),
      ]),
    )

    const secretDump = JSON.stringify(
      await pg.db.execute(
        sql`select token_hash from email_change_requests union all select token_hash from workspace_invites`,
      ),
    )
    expect(secretDump).not.toContain(emailToken)
    expect(secretDump).not.toContain(inviteToken)

    expect(
      await tenants.updateWorkspaceMembership('settings_ws', memberRegistration.user.id, {
        role: 'admin',
        status: 'suspended',
      }),
    ).toMatchObject({ role: 'admin', status: 'suspended' })
    expect(await tenants.removeWorkspaceMembership('settings_ws', memberRegistration.user.id)).toBe(true)
    expect(await tenants.removeWorkspaceMembership('settings_ws', memberRegistration.user.id)).toBe(false)
    expect(await tenants.listWorkspaceMemberships('settings_ws')).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: memberRegistration.user.id }),
      ]),
    )
  })

  it('keeps deleted workspace status terminal', async () => {
    const tenants = new DrizzleTenantStore(pg.db)
    await tenants.createWorkspace({
      id: 'terminal_status_ws',
      name: 'Terminal Status',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
      expectedBusinessSources: 1,
    })

    expect(await tenants.setWorkspaceStatus('terminal_status_ws', 'deleted')).toMatchObject({
      status: 'deleted',
    })
    expect(await tenants.setWorkspaceStatus('terminal_status_ws', 'active')).toBeUndefined()
    expect(
      await (await tenants.forWorkspace('terminal_status_ws')).getWorkspace(),
    ).toMatchObject({ status: 'deleted' })
  })


  it('returns a typed workspace absence', async () => {
    const tenants = new DrizzleTenantStore(pg.db)
    await expect(tenants.forWorkspace('missing_workspace')).rejects.toBeInstanceOf(
      WorkspaceNotFoundError,
    )
  })

})
