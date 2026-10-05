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
 * recurring charge: resume. The local enabling transition is committed under the workspace row
 * lock before touching the provider. Therefore deletion either wins first (provider is never
 * resumed) or sees recurring billing enabled and refuses to delete. Provider failure restores the
 * safer cancel-at-period-end state.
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
      throw new PaymentConflictError('WORKSPACE_INACTIVE')

    // Reserve the commercially enabling transition under the workspace lifecycle lock. If
    // deletion already won, the provider is never called. If this wins, delete observes
    // cancelAtPeriodEnd=false and must refuse until the resume either succeeds or rolls back.
    const committed = await this.workspaceLifecycle.commitResumeIfActive({
      workspaceId,
      subscriptionId: current.id,
      at: at.toISOString(),
    })
    if (!committed) throw new PaymentConflictError('WORKSPACE_INACTIVE')

    try {
      await this.lifecycleProvider.resumeSubscription(current.providerSubscriptionId)
      return committed
    } catch (error) {
      // Prefer a false-negative resume over an orphaned recurring charge. Tightening cancellation
      // is allowed even if another lifecycle action started after our reservation.
      await this.lifecycleBilling.updateSubscriptionLifecycle({
        workspaceId,
        status: 'ACTIVE',
        cancelAtPeriodEnd: true,
        at,
      })
      throw error
    }
  }
}
