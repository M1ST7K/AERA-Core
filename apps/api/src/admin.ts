import type { AuthStore } from '@aera/auth'
import type { BillingFoundationService, PaymentService } from '@aera/billing'
import type {
  AdminPaymentSearchDto,
  AdminSearchDto,
  AdminUserDetailDto,
  AdminSubscriptionSearchDto,
  AdminWorkspaceDetailDto,
} from '@aera/contracts'
import type { TrialStatus } from '@aera/domain'
import type { EntitlementService } from '@aera/entitlements'
import { WorkspaceNotFoundError, type TenantStore } from '@aera/ingestion'

const MAX_RESULTS_PER_KIND = 25
const SCAN_CONCURRENCY = 12

async function mapLimit<T, R>(
  values: readonly T[],
  limit: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (true) {
      const index = cursor++
      if (index >= values.length) return
      results[index] = await mapper(values[index]!)
    }
  })
  await Promise.all(workers)
  return results
}

const includes = (haystack: Array<string | null | undefined>, query: string) =>
  haystack.some((value) => value?.toLowerCase().includes(query))

function safeAuditDetails(
  details: Record<string, unknown>,
): Record<string, string | number | boolean | null | string[]> {
  const safe: Record<string, string | number | boolean | null | string[]> = {}
  for (const [key, value] of Object.entries(details)) {
    if (/token|password|secret|hash|credential|cipher/i.test(key)) continue
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    )
      safe[key] = value
    else if (Array.isArray(value) && value.every((item) => typeof item === 'string'))
      safe[key] = value
  }
  return safe
}

const SAFE_WEBHOOK_ERROR_CODES = new Set([
  'CHECKOUT_IDEMPOTENCY_CONFLICT',
  'CHECKOUT_NOT_FOUND',
  'CHECKOUT_ALREADY_ACTIVE',
  'CHECKOUT_IN_PROGRESS',
  'CHECKOUT_AMOUNT_MISMATCH',
  'PROVIDER_SUBSCRIPTION_MISMATCH',
  'PAYMENT_NOT_FOUND',
  'REFUND_AMOUNT_INVALID',
  'WEBHOOK_REPLAY_CONFLICT',
  'WEBHOOK_NOT_FOUND',
  'WEBHOOK_RETRY_NOT_ALLOWED',
  'WEBHOOK_WORKSPACE_MISMATCH',
  'SUBSCRIPTION_CHANGE_NOT_FOUND',
  'SUBSCRIPTION_CHANGE_MISMATCH',
  'SUBSCRIPTION_CHANGE_IDEMPOTENCY_CONFLICT',
  'SUBSCRIPTION_CHANGE_NOT_ALLOWED',
  'SUBSCRIPTION_CHANGE_NOOP',
  'INVALID_CHECKOUT_SELECTION',
  'INVALID_PROVIDER_EVENT',
  'DOWNGRADE_KEEP_SELECTION_REQUIRED',
  'INVALID_KEEP_INTEGRATION_SELECTION',
  'CHECKOUT_CAPACITY_BELOW_USAGE',
  'PLAN_UNAVAILABLE',
  'PRICE_UNAVAILABLE',
  'CRM_ADDON_UNAVAILABLE',
])

function safeWebhookErrorCode(error: string | null): string | null {
  if (error === null) return null
  const normalized = error.trim()
  return SAFE_WEBHOOK_ERROR_CODES.has(normalized) ? normalized : 'PROCESSING_FAILED'
}

function safeWorkspaceAuditDetails(
  details: Record<string, string | number | boolean | null>,
): Record<string, string | number | boolean | null> {
  return Object.fromEntries(
    Object.entries(safeAuditDetails(details)).filter(
      (entry): entry is [string, string | number | boolean | null] => !Array.isArray(entry[1]),
    ),
  )
}

export class AdminReadService {
  constructor(
    private readonly auth: AuthStore,
    private readonly tenants: TenantStore,
    private readonly billing: BillingFoundationService,
    private readonly payments: PaymentService,
    private readonly entitlements: EntitlementService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Cross-tenant internal search. It deliberately composes existing domain projections instead
   * of bypassing them with raw-table access, so secrets and provider payloads never enter Admin.
   *
   * This is correct for the initial internal control plane. A future indexed admin projection may
   * replace the scan when tenant volume requires it without changing the public Admin contract.
   */
  async search(rawQuery: string): Promise<AdminSearchDto> {
    const query = rawQuery.trim().toLowerCase()
    const users = (await this.auth.listUsers(query, MAX_RESULTS_PER_KIND)).map((user) => ({
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      status: user.status,
      platformRole: user.platformRole ?? 'USER',
      createdAt: user.createdAt,
    }))

    const workspaceIds = await this.tenants.listWorkspaceIds()
    const snapshots = await mapLimit(workspaceIds, SCAN_CONCURRENCY, async (workspaceId) => {
      const repo = await this.tenants.forWorkspace(workspaceId)
      const [workspace, connections, state, paymentRows] = await Promise.all([
        repo.getWorkspace(),
        repo.listConnections(),
        this.billing.workspaceState(workspaceId),
        this.payments.paymentHistory(workspaceId),
      ])
      return { workspace, connections, subscription: state.subscription, paymentRows }
    })

    const workspaces = snapshots
      .filter(({ workspace }) => includes([workspace.id, workspace.name], query))
      .slice(0, MAX_RESULTS_PER_KIND)
      .map(({ workspace }) => ({
        id: workspace.id,
        name: workspace.name,
        status: workspace.status ?? 'active',
        isDemo: workspace.isDemo,
      }))

    const subscriptions: AdminSubscriptionSearchDto[] = snapshots
      .flatMap(({ workspace, subscription }) =>
        subscription &&
        includes(
          [
            subscription.id,
            subscription.providerSubscriptionId,
            subscription.providerCustomerId,
            subscription.planId,
            workspace.id,
            workspace.name,
          ],
          query,
        )
          ? [
              {
                workspaceId: workspace.id,
                id: subscription.id,
                status: subscription.status,
                planId: subscription.planId,
                providerSubscriptionId: subscription.providerSubscriptionId,
              },
            ]
          : [],
      )
      .slice(0, MAX_RESULTS_PER_KIND)

    const paymentMatches: AdminPaymentSearchDto[] = snapshots
      .flatMap(({ workspace, paymentRows }) =>
        paymentRows
          .filter((payment) =>
            includes(
              [
                payment.id,
                payment.providerPaymentId,
                payment.providerInvoiceId,
                workspace.id,
                workspace.name,
              ],
              query,
            ),
          )
          .map((payment) => ({
            workspaceId: workspace.id,
            id: payment.id,
            providerPaymentId: payment.providerPaymentId,
            status: payment.status,
            amountMinor: payment.amountMinor,
            currency: payment.currency,
            createdAt: payment.createdAt,
          })),
      )
      .slice(0, MAX_RESULTS_PER_KIND)

    const integrations = snapshots
      .flatMap(({ workspace, connections }) =>
        connections
          .filter((connection) =>
            includes(
              [
                connection.id,
                connection.providerKey,
                connection.displayName,
                connection.accountDescriptor,
                workspace.id,
                workspace.name,
              ],
              query,
            ),
          )
          .map((connection) => ({
            workspaceId: workspace.id,
            id: connection.id,
            providerKey: connection.providerKey,
            displayName: connection.displayName,
            status: connection.health.status,
          })),
      )
      .slice(0, MAX_RESULTS_PER_KIND)

    return {
      query: rawQuery.trim(),
      users,
      workspaces,
      subscriptions,
      payments: paymentMatches,
      integrations,
    }
  }

  async user(userId: string): Promise<AdminUserDetailDto | null> {
    const user = await this.auth.getUser(userId)
    if (!user) return null

    const [memberships, sessions, audit] = await Promise.all([
      this.tenants.listMemberships(userId),
      this.auth.listSessions(userId),
      this.auth.listAuthAudit(userId, 100),
    ])
    const membershipRows = await mapLimit(memberships, SCAN_CONCURRENCY, async (membership) => {
      try {
        const repo = await this.tenants.forWorkspace(membership.workspaceId)
        const workspace = await repo.getWorkspace()
        return {
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          workspaceStatus: workspace.status ?? 'active',
          role: membership.role,
          membershipStatus: membership.status,
          joinedAt: membership.joinedAt,
        }
      } catch (error) {
        if (!(error instanceof WorkspaceNotFoundError)) throw error
        return {
          workspaceId: membership.workspaceId,
          workspaceName: membership.workspaceId,
          workspaceStatus: 'deleted' as const,
          role: membership.role,
          membershipStatus: membership.status,
          joinedAt: membership.joinedAt,
        }
      }
    })

    return {
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        firstName: user.firstName,
        lastName: user.lastName,
        locale: user.locale ?? 'ru-RU',
        timezone: user.timezone ?? 'Europe/Moscow',
        emailVerifiedAt: user.emailVerifiedAt,
        status: user.status,
        platformRole: user.platformRole ?? 'USER',
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      },
      memberships: membershipRows,
      sessions: sessions
        .slice()
        .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))
        .slice(0, 100)
        .map((session) => ({
          id: session.id,
          client: session.client,
          deviceId: session.deviceId,
          userAgent: session.userAgent,
          createdAt: session.createdAt,
          lastUsedAt: session.lastUsedAt,
          expiresAt: session.refreshExpiresAt,
          revokedAt: session.revokedAt,
          revokedReason: session.revokedReason,
        })),
      audit: audit.map((entry) => ({
        id: entry.id,
        action: entry.action,
        targetType: entry.targetType,
        targetId: entry.targetId,
        at: entry.at,
        requestId: entry.requestId,
        details: safeAuditDetails(entry.details),
      })),
    }
  }

  async workspace(workspaceId: string): Promise<AdminWorkspaceDetailDto | null> {
    let repo
    try {
      repo = await this.tenants.forWorkspace(workspaceId)
    } catch (error) {
      if (error instanceof WorkspaceNotFoundError) return null
      throw error
    }

    const at = this.now()
    const [workspace, memberships, grant, state, connections, jobs, paymentRows, webhooks, audit] =
      await Promise.all([
        repo.getWorkspace(),
        this.tenants.listWorkspaceMemberships(workspaceId),
        this.tenants.getTrialGrantForWorkspace(workspaceId),
        this.billing.workspaceState(workspaceId),
        repo.listConnections(),
        repo.listSyncJobs(),
        this.payments.paymentHistory(workspaceId),
        this.payments.webhookHistory(workspaceId),
        repo.listAudit(),
      ])

    const owner = memberships.find(
      (membership) => membership.role === 'owner' && membership.status === 'active',
    )
    const priorOwnerTrial =
      !grant && owner ? await this.tenants.getTrialGrantForUser(owner.userId) : undefined
    const trialStatus: TrialStatus = grant
      ? Date.parse(grant.endsAt) > at.getTime()
        ? 'TRIALING'
        : 'EXPIRED'
      : !owner || priorOwnerTrial
        ? 'INELIGIBLE'
        : 'NOT_STARTED'
    const resolved = await this.entitlements.resolve({
      workspace,
      trialStatus,
      subscriptionStatus: state.subscription?.status ?? null,
      at,
    })
    const configuration = await this.billing.paidConfiguration(workspaceId)

    const members = await mapLimit(memberships, SCAN_CONCURRENCY, async (membership) => {
      const user = await this.auth.getUser(membership.userId)
      return {
        userId: membership.userId,
        email: user?.email ?? null,
        displayName: user?.displayName ?? membership.userId,
        role: membership.role,
        status: membership.status,
        joinedAt: membership.joinedAt,
      }
    })

    return {
      workspace: {
        id: workspace.id,
        name: workspace.name,
        status: workspace.status ?? 'active',
        isDemo: workspace.isDemo,
        baseCurrency: workspace.baseCurrency,
        timezone: workspace.timezone,
        locale: workspace.locale,
      },
      members,
      trial: {
        status: trialStatus,
        startedAt: grant?.startedAt ?? null,
        endsAt: grant?.endsAt ?? null,
      },
      subscription: state.subscription
        ? {
            id: state.subscription.id,
            status: state.subscription.status,
            planId: state.subscription.planId,
            currentPeriodStart: state.subscription.currentPeriodStart,
            currentPeriodEnd: state.subscription.currentPeriodEnd,
            trialStart: state.subscription.trialStart,
            trialEnd: state.subscription.trialEnd,
            cancelAtPeriodEnd: state.subscription.cancelAtPeriodEnd,
          }
        : null,
      currentPlan: configuration
        ? {
            id: configuration.plan.id,
            code: configuration.plan.code,
            name: configuration.plan.name,
          }
        : null,
      entitlements: resolved,
      integrations: connections.map((connection) => ({
        id: connection.id,
        providerKey: connection.providerKey,
        displayName: connection.displayName,
        status: connection.health.status,
        lastSyncAt:
          connection.health.lastIncrementalSyncAt ?? connection.health.lastApiSuccessAt ?? null,
        lastErrorCode: connection.health.lastErrorCode ?? null,
      })),
      recentSync: jobs
        .slice()
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        .slice(0, 50)
        .map((job) => ({
          id: job.id,
          connectionId: job.connectionId,
          kind: job.kind,
          state: job.state,
          startedAt: job.startedAt,
          finishedAt: job.finishedAt,
          errorCode: job.errorCode,
        })),
      payments: paymentRows.slice(0, 50).map((payment) => ({
        id: payment.id,
        providerPaymentId: payment.providerPaymentId,
        providerInvoiceId: payment.providerInvoiceId,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        status: payment.status,
        refundedAmountMinor: payment.refundedAmountMinor,
        createdAt: payment.createdAt,
        paidAt: payment.paidAt,
        failedAt: payment.failedAt,
      })),
      webhooks: webhooks.map(({ error, ...event }) => ({
        ...event,
        errorCode: safeWebhookErrorCode(error),
      })),
      audit: audit
        .slice()
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, 100)
        .map((entry) => ({
          id: entry.id,
          actorId: entry.actorId,
          action: entry.action,
          targetType: entry.targetType,
          targetId: entry.targetId,
          at: entry.at,
          details: safeWorkspaceAuditDetails(entry.details),
        })),
    }
  }
}
