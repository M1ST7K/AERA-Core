import type { OnboardingStage, TrialGrant, WorkspaceOnboarding } from '@aera/domain'
import type { BootstrapDto } from './index'

export type BootstrapTrialStatus = 'eligible' | 'active' | 'expired' | 'consumed_elsewhere'

export type BootstrapOnboardingDto = {
  workspace: WorkspaceOnboarding
  trial: {
    status: BootstrapTrialStatus
    /** Present only for the selected workspace's own trial; never leaks another workspace grant. */
    grant: TrialGrant | null
  }
}

/**
 * Bootstrap projection backed by server-owned onboarding/trial state.
 * Clients render this state and never advance it themselves.
 */
export type BootstrapWithOnboardingDto = Omit<BootstrapDto, 'onboarding'> & {
  onboarding: BootstrapOnboardingDto | null
}

/** Small convenience type for clients that only need the persisted onboarding stage. */
export type BootstrapOnboardingStage = OnboardingStage
