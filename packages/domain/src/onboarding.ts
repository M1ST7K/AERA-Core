export const ONBOARDING_STAGES = [
  'workspace_created',
  'business_connection_connected',
  'activated',
] as const

export type OnboardingStage = (typeof ONBOARDING_STAGES)[number]

/**
 * Persisted server-owned onboarding state for one workspace.
 *
 * `granteeUserId` is fixed when an owned workspace is created and is the anti-abuse subject for
 * the one-time trial. UI clients only render this state; they never advance it themselves.
 */
export type WorkspaceOnboarding = {
  workspaceId: string
  granteeUserId: string
  stage: OnboardingStage
  firstBusinessConnectionId: string | null
  activatedConnectionId: string | null
  activatedSyncJobId: string | null
  firstIntegrationActivatedAt: string | null
  createdAt: string
  updatedAt: string
}

export const TRIAL_GRANT_TRIGGER = 'FIRST_INTEGRATION_ACTIVATED' as const
export const TRIAL_DURATION_DAYS = 7

/**
 * Immutable proof that the anti-abuse subject received its one AERA trial.
 * The database enforces one grant per grantee and one grant per workspace.
 */
export type TrialGrant = {
  id: string
  workspaceId: string
  granteeUserId: string
  trigger: typeof TRIAL_GRANT_TRIGGER
  sourceConnectionId: string
  sourceSyncJobId: string
  grantedAt: string
  expiresAt: string
}

/** Read-only authority boundary consumed by API projections. */
export interface OnboardingReader {
  getWorkspaceOnboarding(workspaceId: string): Promise<WorkspaceOnboarding | undefined>
  getTrialGrantForWorkspace(workspaceId: string): Promise<TrialGrant | undefined>
  getTrialGrantForGrantee(granteeUserId: string): Promise<TrialGrant | undefined>
}

export type FirstIntegrationActivationResult = {
  onboarding: WorkspaceOnboarding
  /** Null when this grantee has already consumed a trial in another workspace. */
  trialGrant: TrialGrant | null
  /** True only for the transaction that created the immutable grant row. */
  grantCreated: boolean
}
