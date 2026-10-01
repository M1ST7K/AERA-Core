import { MemoryAuthDelivery } from '@aera/auth'
import type { NotificationListDto, NotificationPreferencesDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const NOW = () => new Date('2026-10-01T06:00:00.000Z')

describe('notification HTTP flow', () => {
  it('creates mandatory security alerts and manages ordinary preferences', async () => {
    const delivery = new MemoryAuthDelivery()
    const boot = await bootstrapDemoApi({
      now: NOW,
      corsOrigins: [],
      authDelivery: delivery,
      scrypt: FAST,
    })
    const registered = await boot.auth.register(
      {
        email: 'notify-flow@example.com',
        password: 'notification test passphrase',
        firstName: 'Notify',
      },
      'desktop',
    )
    await boot.auth.verifyEmail(delivery.verification.at(-1)!.token, 'web')
    const headers = {
      authorization: `Bearer ${registered.session.accessToken}`,
      'content-type': 'application/json',
    }

    await boot.auth.changePassword(
      registered.user.id,
      registered.session.sessionId,
      'notification test passphrase',
      'replacement notification passphrase',
      'desktop',
    )

    const initial = (await (
      await boot.app.request('/v1/notifications', { headers })
    ).json()) as NotificationListDto
    expect(initial.unreadCount).toBe(1)
    expect(initial.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'SECURITY_ALERT', severity: 'CRITICAL' }),
      ]),
    )

    const mandatory = await boot.app.request(
      '/v1/notifications/preferences/SECURITY_ALERT',
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ emailEnabled: false, inAppEnabled: true }),
      },
    )
    expect(mandatory.status).toBe(409)
    expect(await mandatory.json()).toMatchObject({
      error: { code: 'MANDATORY_NOTIFICATION' },
    })

    const ordinary = await boot.app.request(
      '/v1/notifications/preferences/PAYMENT_FAILED',
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ emailEnabled: false, inAppEnabled: false }),
      },
    )
    expect(ordinary.status).toBe(200)

    const preferences = (await (
      await boot.app.request('/v1/notifications/preferences', { headers })
    ).json()) as NotificationPreferencesDto
    expect(preferences.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'SECURITY_ALERT',
          emailEnabled: true,
          inAppEnabled: true,
          mandatory: true,
        }),
        expect.objectContaining({
          type: 'PAYMENT_FAILED',
          emailEnabled: false,
          inAppEnabled: false,
        }),
      ]),
    )

    const alert = initial.items.find((item) => item.type === 'SECURITY_ALERT')!
    expect(
      (
        await boot.app.request(`/v1/notifications/${alert.id}/read`, {
          method: 'POST',
          headers,
        })
      ).status,
    ).toBe(204)
    const unread = (await (
      await boot.app.request('/v1/notifications?unreadOnly=true', { headers })
    ).json()) as NotificationListDto
    expect(unread.unreadCount).toBe(0)
  })

  it('creates one in-app invitation for an existing account', async () => {
    const delivery = new MemoryAuthDelivery()
    const boot = await bootstrapDemoApi({
      now: NOW,
      corsOrigins: [],
      authDelivery: delivery,
      scrypt: FAST,
    })
    const invitee = await boot.auth.register(
      {
        email: 'existing-invitee@example.com',
        password: 'invitee test passphrase',
        firstName: 'Invitee',
      },
      'desktop',
    )
    await boot.auth.verifyEmail(delivery.verification.at(-1)!.token, 'web')

    const owner = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as import('@aera/contracts').AuthSessionDto
    const response = await boot.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/team/invites`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${owner.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ email: invitee.user.email, role: 'member' }),
      },
    )
    expect(response.status).toBe(201)

    const list = (await (
      await boot.app.request('/v1/notifications', {
        headers: { authorization: `Bearer ${invitee.session.accessToken}` },
      })
    ).json()) as NotificationListDto
    expect(list.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'INVITATION',
          workspaceId: DEMO_WORKSPACE_ID,
        }),
      ]),
    )
  })

  it('does not let another user mark a notification as read', async () => {
    const delivery = new MemoryAuthDelivery()
    const boot = await bootstrapDemoApi({
      now: NOW,
      corsOrigins: [],
      authDelivery: delivery,
      scrypt: FAST,
    })
    const first = await boot.auth.register(
      {
        email: 'notification-a@example.com',
        password: 'notification a passphrase',
        firstName: 'A',
      },
      'desktop-a',
    )
    await boot.auth.verifyEmail(delivery.verification.at(-1)!.token, 'web-a')
    const second = await boot.auth.register(
      {
        email: 'notification-b@example.com',
        password: 'notification b passphrase',
        firstName: 'B',
      },
      'desktop-b',
    )
    await boot.auth.verifyEmail(delivery.verification.at(-1)!.token, 'web-b')

    await boot.notifications.emit({
      id: 'ntf_private_a',
      userId: first.user.id,
      type: 'SECURITY_ALERT',
      severity: 'CRITICAL',
      title: 'Private',
      body: 'Only user A may read this notification.',
      dedupeKey: 'private:a',
      createdAt: NOW().toISOString(),
    })
    const response = await boot.app.request('/v1/notifications/ntf_private_a/read', {
      method: 'POST',
      headers: { authorization: `Bearer ${second.session.accessToken}` },
    })
    expect(response.status).toBe(404)
  })

})
