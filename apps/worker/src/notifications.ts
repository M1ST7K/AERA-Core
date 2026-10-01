import { randomUUID } from 'node:crypto'
import type { BillingFoundationService, PaymentRepository } from '@aera/billing'
import { workspaceRoleHasPermission, type WorkspacePermission } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { NotificationService, NotificationType } from '@aera/notifications'

type UserDirectory = {
  getUser(userId: string): Promise<
    | {
        id: string
        email: string
        firstName: string
        status: 'ACTIVE' | 'BLOCKED' | 'DELETED'
        disabledAt?: string | null
      }
    | undefined
  >
}

const DAY = 86_400_000
const EVENT_LOOKBACK_MS = 7 * DAY
const TRIAL_WARNING_MS = 3 * DAY

export class ProductNotificationScanner {
  constructor(
    private readonly notifications: NotificationService,
    private readonly tenants: TenantStore,
    private readonly users: UserDirectory,
    private readonly billing: BillingFoundationService,
    private readonly payments: PaymentRepository,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async tick(): Promise<number> {
    let created = 0
    const failures: unknown[] = []
    for (const workspaceId of await this.tenants.listWorkspaceIds()) {
      try {
        created += await this.scanWorkspace(workspaceId)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > 0)
      throw new AggregateError(failures, 'One or more notification workspace scans failed')
    return created
  }

  private async recipients(
    workspaceId: string,
    permission: WorkspacePermission,
  ): Promise<string[]> {
    const memberships = await this.tenants.listWorkspaceMemberships(workspaceId)
    const users = await Promise.all(
      memberships
        .filter(
          (membership) =>
            membership.status === 'active' &&
            workspaceRoleHasPermission(membership.role, permission),
        )
        .map((membership) => this.users.getUser(membership.userId)),
    )
    return users
      .filter(
        (user): user is NonNullable<typeof user> =>
          !!user && user.status === 'ACTIVE' && !user.disabledAt,
      )
      .map((user) => user.id)
  }

  private async emitTo(
    userIds: readonly string[],
    input: {
      workspaceId: string
      type: NotificationType
      severity: 'INFO' | 'WARNING' | 'CRITICAL'
      title: string
      body: string
      actionUrl: string
      dedupeKey: string
      createdAt: string
    },
  ): Promise<number> {
    let created = 0
    for (const userId of userIds) {
      const result = await this.notifications.emit({
        id: `ntf_${randomUUID()}`,
        userId,
        workspaceId: input.workspaceId,
        type: input.type,
        severity: input.severity,
        title: input.title,
        body: input.body,
        actionUrl: input.actionUrl,
        dedupeKey: input.dedupeKey,
        createdAt: input.createdAt,
      })
      if (result.created) created += 1
    }
    return created
  }

  private async scanWorkspace(workspaceId: string): Promise<number> {
    const now = this.now()
    const nowMs = now.getTime()
    const repo = await this.tenants.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') === 'deleted') return 0

    const [billingRecipients, integrationRecipients, trial, state, paymentRows, connections, jobs] =
      await Promise.all([
        this.recipients(workspaceId, 'billing.manage'),
        this.recipients(workspaceId, 'integrations.manage'),
        this.tenants.getTrialGrantForWorkspace(workspaceId),
        this.billing.workspaceState(workspaceId),
        this.payments.listPayments(workspaceId),
        repo.listConnections(),
        repo.listSyncJobs(),
      ])

    let created = 0
    if (trial) {
      const endsMs = Date.parse(trial.endsAt)
      const remaining = endsMs - nowMs
      if (remaining > 0 && remaining <= TRIAL_WARNING_MS) {
        const days = Math.max(1, Math.ceil(remaining / DAY))
        created += await this.emitTo(billingRecipients, {
          workspaceId,
          type: 'TRIAL_ENDING',
          severity: 'WARNING',
          title: 'Пробный период скоро закончится',
          body: `Пробный период ${workspace.name} закончится через ${days} дн. Проверьте тариф, чтобы не потерять запись новых данных.`,
          actionUrl: '#/settings/billing',
          dedupeKey: `trial-ending:${trial.id}:${trial.endsAt}`,
          createdAt: now.toISOString(),
        })
      }
    }

    const subscription = state.subscription
    if (subscription?.status === 'EXPIRED') {
      const marker =
        subscription.providerStateUpdatedAt ??
        subscription.currentPeriodEnd ??
        subscription.trialEnd ??
        subscription.id
      created += await this.emitTo(billingRecipients, {
        workspaceId,
        type: 'SUBSCRIPTION_EXPIRED',
        severity: 'CRITICAL',
        title: 'Подписка AERA истекла',
        body: `Подписка рабочего пространства ${workspace.name} истекла. Новые данные могут быть недоступны до восстановления подписки.`,
        actionUrl: '#/settings/billing',
        dedupeKey: `subscription-expired:${subscription.id}:${marker}`,
        createdAt: now.toISOString(),
      })
    }

    for (const payment of paymentRows) {
      if (
        payment.status !== 'FAILED' ||
        payment.failedAt === null ||
        nowMs - Date.parse(payment.failedAt) > EVENT_LOOKBACK_MS
      )
        continue
      created += await this.emitTo(billingRecipients, {
        workspaceId,
        type: 'PAYMENT_FAILED',
        severity: 'CRITICAL',
        title: 'Платёж не прошёл',
        body: `Не удалось провести платёж AERA на ${(payment.amountMinor / 100).toLocaleString('ru-RU')} ${payment.currency}. Проверьте способ оплаты и состояние подписки.`,
        actionUrl: '#/settings/billing',
        dedupeKey: `payment-failed:${payment.id}`,
        createdAt: payment.failedAt,
      })
    }

    for (const connection of connections) {
      if (
        connection.health.status === 'disconnected' &&
        connection.health.lastErrorCode !== null
      ) {
        created += await this.emitTo(integrationRecipients, {
          workspaceId,
          type: 'CRM_DISCONNECTED',
          severity: 'CRITICAL',
          title: 'Интеграция отключена',
          body: `${connection.displayName} отключена после ошибки ${connection.health.lastErrorCode}. Проверьте подключение.`,
          actionUrl: `#/integrations/${encodeURIComponent(connection.id)}`,
          dedupeKey: `crm-disconnected:${connection.id}:${connection.health.lastErrorCode}:${connection.health.lastApiSuccessAt ?? 'none'}`,
          createdAt: now.toISOString(),
        })
      }
    }

    for (const job of jobs) {
      const finishedAt = job.finishedAt ?? job.startedAt
      if (nowMs - Date.parse(finishedAt) > EVENT_LOOKBACK_MS) continue
      if (job.state === 'auth_required') {
        created += await this.emitTo(integrationRecipients, {
          workspaceId,
          type: 'CRM_AUTH_REQUIRED',
          severity: 'CRITICAL',
          title: 'CRM требует повторной авторизации',
          body: 'AERA не может продолжить синхронизацию, пока доступ к CRM не будет восстановлен.',
          actionUrl: `#/integrations/${encodeURIComponent(job.connectionId)}`,
          dedupeKey: `crm-auth-required:${job.id}`,
          createdAt: finishedAt,
        })
      } else if (job.state === 'failed' || job.state === 'dead_lettered') {
        created += await this.emitTo(integrationRecipients, {
          workspaceId,
          type: 'SYNC_FAILED',
          severity: job.state === 'dead_lettered' ? 'CRITICAL' : 'WARNING',
          title: 'Синхронизация завершилась ошибкой',
          body: `Синхронизация источника не завершилась успешно${job.errorCode ? `: ${job.errorCode}` : ''}. Проверьте интеграцию.`,
          actionUrl: `#/integrations/${encodeURIComponent(job.connectionId)}`,
          dedupeKey: `sync-failed:${job.id}`,
          createdAt: finishedAt,
        })
      }
    }

    return created
  }
}
