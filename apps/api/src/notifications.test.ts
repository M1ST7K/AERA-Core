import { MemoryAuthDelivery } from '@aera/auth'
import type { NotificationListDto, NotificationPreferencesDto } from '@aera/contracts'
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
})
