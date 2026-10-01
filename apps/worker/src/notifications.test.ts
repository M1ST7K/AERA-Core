import {
  BillingFoundationService,
  canonicalMemoryBillingRepository,
  memoryPaymentRepository,
} from '@aera/billing'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { MemoryNotificationRepository, NotificationService } from '@aera/notifications'
import { describe, expect, it } from 'vitest'
import { ProductNotificationScanner } from './notifications'

const NOW = () => new Date('2026-10-01T06:00:00.000Z')

describe('product notification scanner', () => {
  it('emits billing alerts only to permission-bearing members and deduplicates rescans', async () => {
    const tenants = new MemoryTenantStore()
    await tenants.createOwnedWorkspace(
      {
        id: 'notify_ws',
        name: 'Notify Workspace',
        status: 'active',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
        expectedBusinessSources: 1,
      },
      'owner_user',
    )
    await tenants.addMembership({
      workspaceId: 'notify_ws',
      userId: 'member_user',
      role: 'member',
      status: 'active',
      joinedAt: NOW().toISOString(),
    })
    await tenants.claimTrialGrant({
      id: 'trial_notify',
      userId: 'owner_user',
      workspaceId: 'notify_ws',
      startedAt: '2026-09-28T06:00:00.000Z',
      endsAt: '2026-10-03T06:00:00.000Z',
      source: 'FIRST_INTEGRATION_ACTIVATED',
      createdAt: '2026-09-28T06:00:00.000Z',
    })

    const billing = new BillingFoundationService(canonicalMemoryBillingRepository(), {
      subscription: () => 'sub_notify',
      slot: () => 'slot_notify',
    })
    const payments = memoryPaymentRepository()
    await payments.savePayment({
      id: 'payment_notify_failed',
      workspaceId: 'notify_ws',
      subscriptionId: 'sub_notify',
      checkoutAttemptId: null,
      provider: 'test',
      providerPaymentId: 'provider_payment_notify',
      providerInvoiceId: null,
      amountMinor: 299_000,
      currency: 'RUB',
      status: 'FAILED',
      refundedAmountMinor: 0,
      documentUrl: null,
      createdAt: '2026-10-01T05:30:00.000Z',
      paidAt: null,
      failedAt: '2026-10-01T05:30:00.000Z',
      updatedAt: '2026-10-01T05:30:00.000Z',
    })

    const repo = new MemoryNotificationRepository()
    const notifications = new NotificationService(repo)
    const users = new Map([
      [
        'owner_user',
        {
          id: 'owner_user',
          email: 'owner@example.com',
          firstName: 'Owner',
          status: 'ACTIVE' as const,
          disabledAt: null,
        },
      ],
      [
        'member_user',
        {
          id: 'member_user',
          email: 'member@example.com',
          firstName: 'Member',
          status: 'ACTIVE' as const,
          disabledAt: null,
        },
      ],
    ])
    const scanner = new ProductNotificationScanner(
      notifications,
      tenants,
      { async getUser(id) { return users.get(id) } },
      billing,
      payments,
      NOW,
    )

    expect(await scanner.tick()).toBe(2)
    const ownerNotifications = await notifications.listForUser('owner_user')
    expect(ownerNotifications.map((row) => row.type).sort()).toEqual([
      'PAYMENT_FAILED',
      'TRIAL_ENDING',
    ])
    expect(ownerNotifications.map((row) => row.actionUrl)).toEqual([
      '/settings/billing',
      '/settings/billing',
    ])
    expect(await notifications.listForUser('member_user')).toEqual([])
    expect(await scanner.tick()).toBe(0)
  })
})
