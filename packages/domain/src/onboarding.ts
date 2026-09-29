export const ONBOARDING_STEPS = [
  'WORKSPACE_CREATED',
  'CRM_SELECTED',
  'CRM_CONNECTED',
  'MAPPING_REQUIRED',
  'MAPPING_COMPLETED',
  'SYNCING',
  'READY',
] as const

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number]

export type OnboardingProgress = {
  workspaceId: string
  currentStep: OnboardingStep
  selectedProvider: string | null
  connectionCompleted: boolean
  mappingCompleted: boolean
  statusesCompleted: boolean
  initialSyncCompleted: boolean
  completedAt: string | null
  updatedAt: string
}

export type OnboardingEvent =
  | { type: 'PROVIDER_SELECTED'; provider: string }
  | { type: 'CONNECTION_TEST_SUCCEEDED'; provider: string }
  | { type: 'MAPPING_STARTED' }
  | { type: 'MAPPING_VALIDATED' }
  | { type: 'INITIAL_SYNC_STARTED'; provider: string }
  | { type: 'INITIAL_SYNC_SUCCEEDED'; provider: string }

const STEP_RANK = Object.fromEntries(
  ONBOARDING_STEPS.map((step, index) => [step, index]),
) as Record<OnboardingStep, number>

function furthest(current: OnboardingStep, candidate: OnboardingStep): OnboardingStep {
  return STEP_RANK[candidate] > STEP_RANK[current] ? candidate : current
}

export function initialOnboardingProgress(workspaceId: string, at: string): OnboardingProgress {
  return {
    workspaceId,
    currentStep: 'WORKSPACE_CREATED',
    selectedProvider: null,
    connectionCompleted: false,
    mappingCompleted: false,
    statusesCompleted: false,
    initialSyncCompleted: false,
    completedAt: null,
    updatedAt: at,
  }
}

/**
 * Backend-owned monotonic onboarding state machine.
 * Replayed events are safe and never move a workspace backwards.
 */
export function reduceOnboarding(
  current: OnboardingProgress,
  event: OnboardingEvent,
  at: string,
): OnboardingProgress {
  if (current.currentStep === 'READY') return current

  switch (event.type) {
    case 'PROVIDER_SELECTED':
      if (current.connectionCompleted) return current
      return {
        ...current,
        currentStep: furthest(current.currentStep, 'CRM_SELECTED'),
        selectedProvider: event.provider,
        updatedAt: at,
      }
    case 'CONNECTION_TEST_SUCCEEDED':
      return {
        ...current,
        currentStep: furthest(current.currentStep, 'CRM_CONNECTED'),
        selectedProvider: event.provider,
        connectionCompleted: true,
        updatedAt: at,
      }
    case 'MAPPING_STARTED':
      if (!current.connectionCompleted) return current
      return {
        ...current,
        currentStep: furthest(current.currentStep, 'MAPPING_REQUIRED'),
        updatedAt: at,
      }
    case 'MAPPING_VALIDATED':
      if (!current.connectionCompleted) return current
      return {
        ...current,
        currentStep: furthest(current.currentStep, 'MAPPING_COMPLETED'),
        mappingCompleted: true,
        statusesCompleted: true,
        updatedAt: at,
      }
    case 'INITIAL_SYNC_STARTED':
      return {
        ...current,
        currentStep: furthest(current.currentStep, 'SYNCING'),
        selectedProvider: event.provider,
        connectionCompleted: true,
        mappingCompleted: true,
        statusesCompleted: true,
        initialSyncCompleted: false,
        updatedAt: at,
      }
    case 'INITIAL_SYNC_SUCCEEDED':
      return {
        ...current,
        currentStep: 'READY',
        selectedProvider: event.provider,
        connectionCompleted: true,
        mappingCompleted: true,
        statusesCompleted: true,
        initialSyncCompleted: true,
        completedAt: current.completedAt ?? at,
        updatedAt: at,
      }
  }
}
