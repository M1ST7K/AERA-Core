import { MemoryAuthDelivery } from '@aera/auth'
import type { AdminSearchDto, AdminWorkspaceDetailDto, AuthSessionDto } from '@aera/contracts'
import { DEMO_CONNECTIONS, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { MemoryTenantStore } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

const ADMIN_NOW = () => new Date('2026-09-30T10:00:00.000Z')

describe('platform admin HTTP boundary', () => {
  it('does not mask unexpected storage failures as workspace 404s', async () => {
    class FailingAdminStore extends MemoryTenantStore {
      override async forWorkspace(workspaceId: string) {
        if (workspaceId === 'ws_storage_failure')
          throw new Error('simulated storage failure')
        return super.forWorkspace(workspaceId)
      }
    }

    const boot = await bootstrapDemoApi({
      now: ADMIN_NOW,
      corsOrigins: [],
      store: new FailingAdminStore(),
    })
    const session = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const headers = { authorization: `Bearer ${session.accessToken}` }

    const missing = await boot.app.request('/v1/admin/workspaces/ws_missing', { headers })
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({
      error: { code: 'WORKSPACE_NOT_FOUND' },
    })

    const failed = await boot.app.request('/v1/admin/workspaces/ws_storage_failure', {
      headers,
    })
    expect(failed.status).toBe(500)
    expect(await failed.json()).toMatchObject({
      error: { code: 'INTERNAL' },
    })
  })

  it('ignores client-supplied platform role during public registration', async () => {
    const delivery = new MemoryAuthDelivery()
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [], authDelivery: delivery })
    const response = await boot.app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'self-elevate@example.com',
        password: 'long enough password',
        firstName: 'Self',
        platformRole: 'ADMIN',
      }),
    })
    expect(response.status).toBe(201)
    const registered = (await response.json()) as AuthSessionDto
    expect(registered.user.platformRole).toBe('USER')
    await boot.auth.verifyEmail(delivery.verification.at(-1)!.token, 'self-elevate-test')

    const adminAttempt = await boot.app.request('/v1/admin/search?q=self-elevate', {
      headers: { authorization: `Bearer ${registered.accessToken}` },
    })
    expect(adminAttempt.status).toBe(403)
    expect(await adminAttempt.json()).toMatchObject({
      error: { code: 'PLATFORM_PERMISSION_DENIED' },
    })
  })

  it('keeps public registration at platform USER and denies customer access to /admin', async () => {
    const delivery = new MemoryAuthDelivery()
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [], authDelivery: delivery })
    const registered = await boot.auth.register(
      {
        email: 'customer-owner@example.com',
        password: 'customer owner password',
        firstName: 'Customer',
      },
      'admin-boundary-test',
    )
    expect(registered.user.platformRole).toBe('USER')
    await boot.auth.verifyEmail(delivery.verification.at(-1)!.token, 'admin-boundary-test')
    await boot.runtime.store.createOwnedWorkspace(
      {
        id: 'customer_owner_ws',
        name: 'Customer Owner Workspace',
        status: 'active',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: {
          maxBusinessConnections: 3,
          maxUsers: 5,
          maxLocations: 3,
          historyDays: 90,
          aiEnabled: false,
          advancedInsights: false,
          exportEnabled: false,
        },
      },
      registered.user.id,
    )

    const denied = await boot.app.request('/v1/admin/search?q=customer', {
      headers: { authorization: `Bearer ${registered.session.accessToken}` },
    })
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({
      error: { code: 'PLATFORM_PERMISSION_DENIED' },
    })
  })

  it('lets ADMIN search users/workspaces/integrations and inspect a workspace without secrets', async () => {
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [] })
    const session = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    expect(session.user.platformRole).toBe('ADMIN')
    const headers = { authorization: `Bearer ${session.accessToken}` }

    const userSearch = await boot.app.request('/v1/admin/search?q=user_demo_owner', { headers })
    expect(userSearch.status).toBe(200)
    const users = (await userSearch.json()) as AdminSearchDto
    expect(users.users).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'user_demo_owner', platformRole: 'ADMIN' }),
      ]),
    )

    const integrationSearch = await boot.app.request(
      `/v1/admin/search?q=${encodeURIComponent(DEMO_CONNECTIONS.crm)}`,
      { headers },
    )
    expect(integrationSearch.status).toBe(200)
    expect(((await integrationSearch.json()) as AdminSearchDto).integrations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          workspaceId: DEMO_WORKSPACE_ID,
          id: DEMO_CONNECTIONS.crm,
        }),
      ]),
    )

    const detailResponse = await boot.app.request(
      `/v1/admin/workspaces/${DEMO_WORKSPACE_ID}`,
      { headers },
    )
    expect(detailResponse.status).toBe(200)
    const detail = (await detailResponse.json()) as AdminWorkspaceDetailDto
    expect(detail.workspace.id).toBe(DEMO_WORKSPACE_ID)
    expect(detail.members).toEqual(
      expect.arrayContaining([expect.objectContaining({ userId: 'user_demo_owner', role: 'owner' })]),
    )
    expect(detail.integrations.map((item) => item.id)).toContain(DEMO_CONNECTIONS.crm)

    const serialized = JSON.stringify(detail)
    expect(serialized).not.toMatch(/passwordHash|refreshHash|accessHash|ciphertext|tokenHash|documentUrl/i)
  })

  it('shows trial ineligible after the owner used a trial elsewhere', async () => {
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [] })
    const at = ADMIN_NOW().toISOString()
    await boot.auth.store.ensureUser({
      id: 'trial_history_owner',
      email: 'trial-history-owner@example.com',
      displayName: 'Trial History Owner',
      firstName: 'Trial',
      lastName: 'Owner',
      emailVerifiedAt: at,
      status: 'ACTIVE',
      platformRole: 'USER',
      createdAt: at,
      updatedAt: at,
      disabledAt: null,
    })
    const makeWorkspace = (id: string) => ({
      id,
      name: id,
      status: 'active' as const,
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: {
        maxBusinessConnections: 3,
        maxUsers: 5,
        maxLocations: 3,
        historyDays: 90,
        aiEnabled: false,
        advancedInsights: false,
        exportEnabled: false,
      },
      expectedBusinessSources: 1,
    })
    await boot.runtime.store.createOwnedWorkspace(
      makeWorkspace('ws_trial_consumed'),
      'trial_history_owner',
    )
    await boot.runtime.store.createOwnedWorkspace(
      makeWorkspace('ws_trial_ineligible'),
      'trial_history_owner',
    )
    await boot.runtime.store.claimTrialGrant({
      id: 'trial_history_grant',
      userId: 'trial_history_owner',
      workspaceId: 'ws_trial_consumed',
      startedAt: '2026-09-29T10:00:00.000Z',
      endsAt: '2026-10-06T10:00:00.000Z',
      source: 'FIRST_INTEGRATION_ACTIVATED',
      createdAt: '2026-09-29T10:00:00.000Z',
    })

    const adminSession = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const response = await boot.app.request(
      '/v1/admin/workspaces/ws_trial_ineligible',
      { headers: { authorization: `Bearer ${adminSession.accessToken}` } },
    )
    expect(response.status).toBe(200)
    expect((await response.json()) as AdminWorkspaceDetailDto).toMatchObject({
      trial: { status: 'INELIGIBLE', startedAt: null, endsAt: null },
    })
  })

  it('allows SUPPORT to use read-only admin inspection without workspace membership', async () => {
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [] })
    const at = ADMIN_NOW().toISOString()
    await boot.auth.store.ensureUser({
      id: 'support_operator',
      email: 'support@aera.invalid',
      displayName: 'Support Operator',
      firstName: 'Support',
      lastName: 'Operator',
      emailVerifiedAt: at,
      status: 'ACTIVE',
      platformRole: 'SUPPORT',
      createdAt: at,
      updatedAt: at,
      disabledAt: null,
    })
    const support = await boot.auth.issueSession('support_operator', 'support-test')
    expect(await boot.runtime.store.listMemberships('support_operator')).toEqual([])

    const response = await boot.app.request(
      `/v1/admin/workspaces/${DEMO_WORKSPACE_ID}`,
      { headers: { authorization: `Bearer ${support.accessToken}` } },
    )
    expect(response.status).toBe(200)
  })

  it('rejects unbounded or meaningless admin search queries', async () => {
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [] })
    const session = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const headers = { authorization: `Bearer ${session.accessToken}` }
    expect((await boot.app.request('/v1/admin/search?q=x', { headers })).status).toBe(400)
    expect(
      (
        await boot.app.request(`/v1/admin/search?q=${'x'.repeat(121)}`, {
          headers,
        })
      ).status,
    ).toBe(400)
  })

  it('executes audited ADMIN-only workspace support actions with an explicit reason', async () => {
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [] })
    const adminSession = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const headers = {
      authorization: `Bearer ${adminSession.accessToken}`,
      'content-type': 'application/json',
    }
    const at = '2026-09-30T10:00:00.000Z'
    await boot.auth.store.ensureUser({
      id: 'support_customer_owner',
      email: 'owner-support-case@example.com',
      displayName: 'Support Customer',
      firstName: 'Support',
      lastName: 'Customer',
      emailVerifiedAt: at,
      status: 'ACTIVE',
      platformRole: 'USER',
      createdAt: at,
      updatedAt: at,
      disabledAt: null,
    })
    await boot.runtime.store.createOwnedWorkspace(
      {
        id: 'ws_admin_actions',
        name: 'Admin Actions Customer',
        status: 'active',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: {
          maxBusinessConnections: 3,
          maxUsers: 5,
          maxLocations: 3,
          historyDays: 90,
          aiEnabled: false,
          advancedInsights: false,
          exportEnabled: false,
        },
      },
      'support_customer_owner',
    )
    await boot.runtime.store.claimTrialGrant({
      id: 'trial_admin_actions',
      userId: 'support_customer_owner',
      workspaceId: 'ws_admin_actions',
      startedAt: '2026-09-29T10:00:00.000Z',
      endsAt: '2026-10-06T10:00:00.000Z',
      source: 'FIRST_INTEGRATION_ACTIVATED',
      createdAt: at,
    })
    await boot.billing.syncTrialSubscription({
      workspaceId: 'ws_admin_actions',
      trialStart: '2026-09-29T10:00:00.000Z',
      trialEnd: '2026-10-06T10:00:00.000Z',
      status: 'TRIALING',
      at: new Date(at),
    })

    const extend = await boot.app.request('/v1/admin/workspaces/ws_admin_actions/trial/extend', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        endsAt: '2026-10-20T10:00:00.000Z',
        reason: 'Customer support approved trial extension',
      }),
    })
    expect(extend.status).toBe(200)
    expect(await boot.runtime.store.getTrialGrantForWorkspace('ws_admin_actions')).toMatchObject({
      endsAt: '2026-10-20T10:00:00.000Z',
      endedAt: null,
    })
    expect((await boot.billing.workspaceState('ws_admin_actions')).subscription).toMatchObject({
      status: 'TRIALING',
      trialEnd: '2026-10-20T10:00:00.000Z',
    })

    const start = (await boot.billing.catalog(new Date(at), 'MONTH'))[0]!
    await boot.billing.activatePaidSubscription({
      workspaceId: 'ws_admin_actions',
      planId: start.plan.id,
      planPriceId: start.price.id,
      crmAddonPriceId: null,
      extraCrmSlots: 0,
      providerCustomerId: 'customer_admin_actions',
      providerSubscriptionId: 'provider_sub_admin_actions',
      providerStateUpdatedAt: '2026-09-30T10:05:00.000Z',
      currentPeriodStart: '2026-09-30T10:05:00.000Z',
      currentPeriodEnd: '2026-10-30T10:05:00.000Z',
      at: new Date('2026-09-30T10:05:00.000Z'),
    })
    const paidTrialExtension = await boot.app.request(
      '/v1/admin/workspaces/ws_admin_actions/trial/extend',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          endsAt: '2026-11-01T10:00:00.000Z',
          reason: 'Must not mix trial with paid lifecycle',
        }),
      },
    )
    expect(paidTrialExtension.status).toBe(409)
    expect(await paidTrialExtension.json()).toMatchObject({
      error: { code: 'TRIAL_EXTENSION_NOT_ALLOWED' },
    })
    expect(await boot.runtime.store.getTrialGrantForWorkspace('ws_admin_actions')).toMatchObject({
      endsAt: '2026-10-20T10:00:00.000Z',
    })

    const grant = await boot.app.request(
      '/v1/admin/workspaces/ws_admin_actions/entitlements/temporary',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          key: 'exports.enabled',
          value: true,
          endsAt: '2026-10-10T10:00:00.000Z',
          reason: 'Temporary export access for support case',
        }),
      },
    )
    expect(grant.status).toBe(201)
    expect(await grant.json()).toMatchObject({
      grant: { key: 'exports.enabled', value: true, sourceType: 'MANUAL' },
    })

    const refresh = await boot.app.request(
      '/v1/admin/workspaces/ws_admin_actions/entitlements/refresh',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ reason: 'Recompute after temporary grant' }),
      },
    )
    expect(refresh.status).toBe(200)

    const suspend = await boot.app.request('/v1/admin/workspaces/ws_admin_actions/status', {
      method: 'POST',
      headers,
      body: JSON.stringify({ status: 'suspended', reason: 'Fraud review support case' }),
    })
    expect(suspend.status).toBe(200)
    expect((await boot.runtime.store.forWorkspace('ws_admin_actions')).getWorkspace()).resolves.toMatchObject({
      status: 'suspended',
    })

    const resume = await boot.app.request('/v1/admin/workspaces/ws_admin_actions/status', {
      method: 'POST',
      headers,
      body: JSON.stringify({ status: 'active', reason: 'Fraud review cleared' }),
    })
    expect(resume.status).toBe(200)

    const audit = await (await boot.runtime.store.forWorkspace('ws_admin_actions')).listAudit()
    expect(audit.map((entry) => entry.action)).toEqual(
      expect.arrayContaining([
        'ADMIN_ACTION_REQUESTED',
        'ADMIN_TRIAL_EXTENDED',
        'ADMIN_ENTITLEMENT_GRANTED',
        'ADMIN_ENTITLEMENTS_REFRESHED',
        'ADMIN_WORKSPACE_STATUS_CHANGED',
      ]),
    )
    expect(JSON.stringify(audit)).toContain('support case')
  })

  it('keeps SUPPORT read-only and requires a meaningful reason for ADMIN mutations', async () => {
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [] })
    const at = ADMIN_NOW().toISOString()
    await boot.auth.store.ensureUser({
      id: 'readonly_support',
      email: 'readonly-support@aera.invalid',
      displayName: 'Read Only Support',
      firstName: 'Read',
      lastName: 'Support',
      emailVerifiedAt: at,
      status: 'ACTIVE',
      platformRole: 'SUPPORT',
      createdAt: at,
      updatedAt: at,
      disabledAt: null,
    })
    const support = await boot.auth.issueSession('readonly_support', 'support-test')
    const supportMutation = await boot.app.request(
      `/v1/admin/workspaces/${DEMO_WORKSPACE_ID}/entitlements/refresh`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${support.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ reason: 'Support should not mutate' }),
      },
    )
    expect(supportMutation.status).toBe(403)

    const adminSession = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const missingReason = await boot.app.request(
      `/v1/admin/workspaces/${DEMO_WORKSPACE_ID}/entitlements/refresh`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminSession.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ reason: 'no' }),
      },
    )
    expect(missingReason.status).toBe(400)
    expect(await missingReason.json()).toMatchObject({
      error: { code: 'ADMIN_REASON_REQUIRED' },
    })
  })

  it('retries sync and disables an integration through explicit audited admin actions', async () => {
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [] })
    const adminSession = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const headers = {
      authorization: `Bearer ${adminSession.accessToken}`,
      'content-type': 'application/json',
    }

    const retry = await boot.app.request(
      `/v1/admin/workspaces/${DEMO_WORKSPACE_ID}/integrations/${DEMO_CONNECTIONS.crm}/retry-sync`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ reason: 'Retry failed CRM synchronization' }),
      },
    )
    expect(retry.status).toBe(202)
    await boot.syncIdle()

    const disable = await boot.app.request(
      `/v1/admin/workspaces/${DEMO_WORKSPACE_ID}/integrations/${DEMO_CONNECTIONS.crm}/disable`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ reason: 'Disable connection for support investigation' }),
      },
    )
    expect(disable.status).toBe(204)

    const repo = await boot.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    expect(await repo.getConnection(DEMO_CONNECTIONS.crm)).toMatchObject({
      health: { status: 'disconnected' },
    })
    const actions = (await repo.listAudit()).map((entry) => entry.action)
    expect(actions).toEqual(
      expect.arrayContaining(['ADMIN_SYNC_RETRIED', 'ADMIN_INTEGRATION_DISABLED']),
    )
  })

  it('audits a failed webhook replay request without fabricating provider input', async () => {
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [] })
    const adminSession = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const response = await boot.app.request(
      `/v1/admin/workspaces/${DEMO_WORKSPACE_ID}/webhooks/webhook_missing/retry`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminSession.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ reason: 'Retry known failed provider event' }),
      },
    )
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'WEBHOOK_NOT_FOUND' } })
    const audit = await (await boot.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)).listAudit()
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'ADMIN_ACTION_REQUESTED',
          targetId: 'webhook_missing',
          details: expect.objectContaining({
            operation: 'payment_webhook_retry',
            reason: 'Retry known failed provider event',
          }),
        }),
        expect.objectContaining({
          action: 'ADMIN_WEBHOOK_RETRIED',
          targetId: 'webhook_missing',
          details: expect.objectContaining({ outcome: 'failed', errorCode: 'WEBHOOK_NOT_FOUND' }),
        }),
      ]),
    )
  })

  it('rejects deleted workspace resurrection and fractional capacity grants', async () => {
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [] })
    const adminSession = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const headers = {
      authorization: `Bearer ${adminSession.accessToken}`,
      'content-type': 'application/json',
    }
    await boot.runtime.store.createWorkspace({
      id: 'ws_deleted_admin',
      name: 'Deleted Admin Case',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: {
        maxBusinessConnections: 3,
        maxUsers: 5,
        maxLocations: 3,
        historyDays: 90,
        aiEnabled: false,
        advancedInsights: false,
        exportEnabled: false,
      },
    })
    await boot.runtime.store.setWorkspaceStatus('ws_deleted_admin', 'deleted')

    const resurrect = await boot.app.request('/v1/admin/workspaces/ws_deleted_admin/status', {
      method: 'POST',
      headers,
      body: JSON.stringify({ status: 'active', reason: 'Attempt to restore deleted workspace' }),
    })
    expect(resurrect.status).toBe(409)
    expect(await resurrect.json()).toMatchObject({
      error: { code: 'DELETED_WORKSPACE_IMMUTABLE' },
    })
    expect(
      (await boot.runtime.store.forWorkspace('ws_deleted_admin')).getWorkspace(),
    ).resolves.toMatchObject({
      status: 'deleted',
    })

    const deletedGrant = await boot.app.request(
      '/v1/admin/workspaces/ws_deleted_admin/entitlements/temporary',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          key: 'exports.enabled',
          value: true,
          endsAt: '2026-10-10T10:00:00.000Z',
          reason: 'Attempt to mutate deleted workspace',
        }),
      },
    )
    expect(deletedGrant.status).toBe(409)
    expect(await deletedGrant.json()).toMatchObject({
      error: { code: 'DELETED_WORKSPACE_IMMUTABLE' },
    })

    const fractional = await boot.app.request(
      '/v1/admin/workspaces/ws_deleted_admin/entitlements/temporary',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          key: 'team.maxMembers',
          value: 2.5,
          endsAt: '2026-10-10T10:00:00.000Z',
          reason: 'Invalid fractional support capacity',
        }),
      },
    )
    expect(fractional.status).toBe(400)
    expect(await fractional.json()).toMatchObject({
      error: { code: 'VALIDATION_FAILED' },
    })
  })

  it('redacts arbitrary stored webhook error text from support read models', async () => {
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [] })
    boot.payments.webhookHistory = async () => [
      {
        id: 'webhook_unsafe_error',
        provider: 'test',
        providerEventId: 'provider_unsafe_error',
        type: 'payment.failed',
        status: 'FAILED',
        receivedAt: '2026-09-30T09:59:00.000Z',
        processedAt: '2026-09-30T09:59:01.000Z',
        error: 'Authorization: Bearer must-not-leak',
        attempts: 1,
      },
      {
        id: 'webhook_safe_error',
        provider: 'test',
        providerEventId: 'provider_safe_error',
        type: 'payment.failed',
        status: 'FAILED',
        receivedAt: '2026-09-30T09:58:00.000Z',
        processedAt: '2026-09-30T09:58:01.000Z',
        error: 'CHECKOUT_AMOUNT_MISMATCH',
        attempts: 1,
      },
    ]

    const adminSession = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const response = await boot.app.request(
      `/v1/admin/workspaces/${DEMO_WORKSPACE_ID}`,
      { headers: { authorization: `Bearer ${adminSession.accessToken}` } },
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as AdminWorkspaceDetailDto
    expect(body.webhooks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'webhook_unsafe_error',
          errorCode: 'PROCESSING_FAILED',
        }),
        expect.objectContaining({
          id: 'webhook_safe_error',
          errorCode: 'CHECKOUT_AMOUNT_MISMATCH',
        }),
      ]),
    )
    expect(JSON.stringify(body)).not.toContain('must-not-leak')
    expect(JSON.stringify(body)).not.toContain('Authorization: Bearer')
  })

  it('redacts secret-like workspace audit detail keys from support read models', async () => {
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [] })
    const adminSession = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const repo = await boot.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    await repo.appendAudit({
      id: 'aud_admin_redaction',
      actorId: 'system',
      action: 'workspace_changed',
      targetType: 'workspace',
      targetId: DEMO_WORKSPACE_ID,
      at: '2026-09-30T12:00:00.000Z',
      details: {
        reason: 'safe support context',
        secretToken: 'must-not-leak',
        credentialHint: 'must-not-leak',
      } as unknown as Record<string, string | number | boolean | null>,
    })

    const response = await boot.app.request(
      `/v1/admin/workspaces/${DEMO_WORKSPACE_ID}`,
      { headers: { authorization: `Bearer ${adminSession.accessToken}` } },
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      audit: Array<{ id: string; details: Record<string, unknown> }>
    }
    const entry = body.audit.find((candidate) => candidate.id === 'aud_admin_redaction')
    expect(entry?.details).toEqual({ reason: 'safe support context' })
    expect(JSON.stringify(body)).not.toContain('must-not-leak')
  })

  it('serializes concurrent temporary entitlement grants', async () => {
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [] })
    const adminSession = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    await boot.runtime.store.createWorkspace({
      id: 'ws_entitlement_race',
      name: 'Entitlement Race',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: {
        maxBusinessConnections: 3,
        maxUsers: 5,
        maxLocations: 3,
        historyDays: 90,
        aiEnabled: false,
        advancedInsights: false,
        exportEnabled: false,
      },
      expectedBusinessSources: 1,
    })
    const headers = {
      authorization: `Bearer ${adminSession.accessToken}`,
      'content-type': 'application/json',
    }
    const request = (value: number, reason: string) =>
      boot.app.request('/v1/admin/workspaces/ws_entitlement_race/entitlements/temporary', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          key: 'history.days',
          value,
          endsAt: '2026-10-10T10:00:00.000Z',
          reason,
        }),
      })

    const responses = await Promise.all([
      request(365, 'Concurrent high history grant'),
      request(180, 'Concurrent lower history grant'),
    ])
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409])

    const conflict = responses.find((response) => response.status === 409)!
    expect(await conflict.json()).toMatchObject({
      error: { code: 'ADMIN_ENTITLEMENT_REDUCTION_NOT_ALLOWED' },
    })

    const detail = await boot.app.request('/v1/admin/workspaces/ws_entitlement_race', {
      headers,
    })
    expect(detail.status).toBe(200)
    const effective = (await detail.json()) as AdminWorkspaceDetailDto
    expect([180, 365]).toContain(effective.entitlements.values['history.days'])
  })

  it('rejects temporary entitlement reductions', async () => {
    const boot = await bootstrapDemoApi({ now: ADMIN_NOW, corsOrigins: [] })
    const adminSession = (await (
      await boot.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    const headers = {
      authorization: `Bearer ${adminSession.accessToken}`,
      'content-type': 'application/json',
    }

    const disableBoolean = await boot.app.request(
      `/v1/admin/workspaces/${DEMO_WORKSPACE_ID}/entitlements/temporary`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          key: 'exports.enabled',
          value: false,
          endsAt: '2026-10-10T10:00:00.000Z',
          reason: 'Should not reduce customer access',
        }),
      },
    )
    expect(disableBoolean.status).toBe(409)
    expect(await disableBoolean.json()).toMatchObject({
      error: { code: 'ADMIN_ENTITLEMENT_REDUCTION_NOT_ALLOWED' },
    })

    const lowerLimit = await boot.app.request(
      `/v1/admin/workspaces/${DEMO_WORKSPACE_ID}/entitlements/temporary`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          key: 'history.days',
          value: 1,
          endsAt: '2026-10-10T10:00:00.000Z',
          reason: 'Should not reduce customer history',
        }),
      },
    )
    expect(lowerLimit.status).toBe(409)
    expect(await lowerLimit.json()).toMatchObject({
      error: { code: 'ADMIN_ENTITLEMENT_REDUCTION_NOT_ALLOWED' },
    })
  })

})
