import { MemoryAuthDelivery } from '@aera/auth'
import type { AuthSessionDto, BootstrapDto, WorkspaceSummaryDto } from '@aera/contracts'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

const jsonHeaders = (accessToken: string) => ({
  authorization: `Bearer ${accessToken}`,
  'content-type': 'application/json',
})

describe('workspace deletion lifecycle', () => {
  it('requires OWNER reauthentication and exact confirmation before irreversible soft-delete', async () => {
    const delivery = new MemoryAuthDelivery()
    const boot = await bootstrapDemoApi({ corsOrigins: [], authDelivery: delivery })

    const ownerPassword = 'owner password long enough'
    const owner = await boot.auth.register(
      { email: 'delete-owner@example.com', password: ownerPassword, firstName: 'Owner' },
      'workspace-delete-test',
    )
    await boot.auth.verifyEmail(delivery.verification.at(-1)!.token, 'workspace-delete-test')

    const createdResponse = await boot.app.request('/v1/workspaces', {
      method: 'POST',
      headers: jsonHeaders(owner.session.accessToken),
      body: JSON.stringify({
        name: 'Delete Me',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        expectedBusinessSources: 1,
      }),
    })
    expect(createdResponse.status).toBe(201)
    const workspace = (await createdResponse.json()) as WorkspaceSummaryDto

    const member = await boot.auth.register(
      {
        email: 'delete-member@example.com',
        password: 'member password long enough',
        firstName: 'Member',
      },
      'workspace-delete-member-test',
    )
    await boot.auth.verifyEmail(delivery.verification.at(-1)!.token, 'workspace-delete-member-test')
    await boot.runtime.store.addMembership({
      workspaceId: workspace.id,
      userId: member.user.id,
      role: 'member',
      status: 'active',
    })

    const memberDelete = await boot.app.request(`/v1/workspaces/${workspace.id}/delete`, {
      method: 'POST',
      headers: jsonHeaders(member.session.accessToken),
      body: JSON.stringify({ confirmation: 'Delete Me', currentPassword: 'member password long enough' }),
    })
    expect(memberDelete.status).toBe(403)
    expect(await memberDelete.json()).toMatchObject({ error: { code: 'OWNER_REQUIRED' } })

    const wrongConfirmation = await boot.app.request(`/v1/workspaces/${workspace.id}/delete`, {
      method: 'POST',
      headers: jsonHeaders(owner.session.accessToken),
      body: JSON.stringify({ confirmation: 'delete me', currentPassword: ownerPassword }),
    })
    expect(wrongConfirmation.status).toBe(400)
    expect(await wrongConfirmation.json()).toMatchObject({
      error: {
        code: 'WORKSPACE_CONFIRMATION_MISMATCH',
        fields: { confirmation: 'MISMATCH' },
      },
    })

    const wrongPassword = await boot.app.request(`/v1/workspaces/${workspace.id}/delete`, {
      method: 'POST',
      headers: jsonHeaders(owner.session.accessToken),
      body: JSON.stringify({ confirmation: 'Delete Me', currentPassword: 'definitely wrong password' }),
    })
    expect(wrongPassword.status).toBe(401)
    expect(await wrongPassword.json()).toMatchObject({ error: { code: 'REAUTHENTICATION_FAILED' } })

    const deletedResponse = await boot.app.request(`/v1/workspaces/${workspace.id}/delete`, {
      method: 'POST',
      headers: jsonHeaders(owner.session.accessToken),
      body: JSON.stringify({ confirmation: 'Delete Me', currentPassword: ownerPassword }),
    })
    expect(deletedResponse.status).toBe(200)
    expect(await deletedResponse.json()).toEqual({ workspaceId: workspace.id, status: 'deleted' })

    const deletedRepo = await boot.runtime.store.forWorkspace(workspace.id)
    expect(await deletedRepo.getWorkspace()).toMatchObject({ status: 'deleted' })
    expect((await deletedRepo.listAudit()).map((entry) => entry.action)).toEqual(
      expect.arrayContaining(['WORKSPACE_DELETION_REQUESTED', 'WORKSPACE_DELETED']),
    )

    const requestedBootstrap = await boot.app.request(`/v1/bootstrap?workspaceId=${workspace.id}`, {
      headers: { authorization: `Bearer ${owner.session.accessToken}` },
    })
    expect(requestedBootstrap.status).toBe(404)
    expect(await requestedBootstrap.json()).toMatchObject({ error: { code: 'WORKSPACE_NOT_FOUND' } })

    const bootstrapResponse = await boot.app.request('/v1/bootstrap', {
      headers: { authorization: `Bearer ${owner.session.accessToken}` },
    })
    expect(bootstrapResponse.status).toBe(200)
    const bootstrap = (await bootstrapResponse.json()) as BootstrapDto
    expect(bootstrap.state).toBe('WORKSPACE_REQUIRED')
    expect(bootstrap.organizations).toEqual([])
  })

  it('keeps demo workspace immutable', async () => {
    const boot = await bootstrapDemoApi({ corsOrigins: [] })
    const session = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const bootstrap = (await (
      await boot.app.request('/v1/bootstrap', {
        headers: { authorization: `Bearer ${session.accessToken}` },
      })
    ).json()) as BootstrapDto
    const demo = bootstrap.organization!

    const response = await boot.app.request(`/v1/workspaces/${demo.id}/delete`, {
      method: 'POST',
      headers: jsonHeaders(session.accessToken),
      body: JSON.stringify({ confirmation: demo.name, currentPassword: 'not-used-for-demo' }),
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'DEMO_WORKSPACE_IMMUTABLE' } })
  })
})
