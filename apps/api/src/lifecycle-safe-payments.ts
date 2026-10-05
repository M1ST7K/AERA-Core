import {
  PaymentConflictError,
  PaymentProviderUnconfiguredError,
  PaymentService,
} from '@aera/billing'
import type { Subscription } from '@aera/domain'

type PaymentArgs = ConstructorParameters<typeof PaymentService>

type WorkspaceBillingLifecycle = {
  workspaceActive(workspaceId: string): Promise<boolean>
  commitResumeIfActive(input: {
    workspaceId: string
    subscriptionId: string
    at: string
  }): Promise<Subscription | null>
}

/**
 * PaymentService specialization for the only customer billing transition that can resurrect a
 * recurring charge: resume. A provider call may race a workspace soft-delete across processes,
 * so the local commit is fenced by the workspace lifecycle row. If deletion wins after the
 * provider resumed, immediately compensate by scheduling cancellation again.
 */
export class LifecycleSafePaymentService extends PaymentService {
  constructor(
    private readonly lifecycleBilling: PaymentArgs[0],
    repo: PaymentArgs[1],
    entitlements: PaymentArgs[2],
    private readonly lifecycleProvider: PaymentArgs[3],
    ids: PaymentArgs[4],
    hooks: PaymentArgs[5],
    private readonly workspaceLifecycle: WorkspaceBillingLifecycle,
  ) {
    super(lifecycleBilling, repo, entitlements, lifecycleProvider, ids, hooks)
  }

  override async resumeSubscription(workspaceId: string, at: Date): Promise<Subscription> {
    if (!this.lifecycleProvider.configured) throw new PaymentProviderUnconfiguredError()

    const current = (await this.lifecycleBilling.workspaceState(workspaceId)).subscription
    if (!current?.providerSubscriptionId || current.status !== 'ACTIVE')
      throw new PaymentConflictError('PROVIDER_SUBSCRIPTION_MISMATCH')
    if (!current.cancelAtPeriodEnd) return current
    if (!(await this.workspaceLifecycle.workspaceActive(workspaceId)))
      throw new PaymentConflictError('SUBSCRIPTION_CHANGE_NOT_ALLOWED')

    await this.lifecycleProvider.resumeSubscription(current.providerSubscriptionId)

    try {
      const committed = await this.workspaceLifecycle.commitResumeIfActive({
        workspaceId,
        subscriptionId: current.id,
        at: at.toISOString(),
      })
      if (committed) return committed
    } catch (commitError) {
      try {
        await this.lifecycleProvider.scheduleCancellation(current.providerSubscriptionId)
      } catch (compensationError) {
        throw new AggregateError(
          [commitError, compensationError],
          'Workspace resume commit failed and provider cancellation compensation also failed',
        )
      }
      throw commitError
    }

    try {
      await this.lifecycleProvider.scheduleCancellation(current.providerSubscriptionId)
    } catch (compensationError) {
      throw new AggregateError(
        [new PaymentConflictError('SUBSCRIPTION_CHANGE_NOT_ALLOWED'), compensationError],
        'Workspace was deleted during subscription resume and provider cancellation compensation failed',
      )
    }
    throw new PaymentConflictError('SUBSCRIPTION_CHANGE_NOT_ALLOWED')
  }
}
