import { describe, expect, it } from 'vitest'
import { initialOnboardingProgress, reduceOnboarding } from './onboarding'

describe('onboarding state machine', () => {
  const at = '2026-09-29T10:00:00.000Z'

  it('advances monotonically from workspace creation to ready', () => {
    let state = initialOnboardingProgress('ws_1', at)
    state = reduceOnboarding(state, { type: 'PROVIDER_SELECTED', provider: 'rest' }, at)
    expect(state.currentStep).toBe('CRM_SELECTED')
    state = reduceOnboarding(
      state,
      { type: 'CONNECTION_TEST_SUCCEEDED', provider: 'rest' },
      at,
    )
    state = reduceOnboarding(state, { type: 'MAPPING_STARTED' }, at)
    expect(state.currentStep).toBe('MAPPING_REQUIRED')
    state = reduceOnboarding(state, { type: 'MAPPING_VALIDATED' }, at)
    expect(state.currentStep).toBe('MAPPING_COMPLETED')
    state = reduceOnboarding(state, { type: 'INITIAL_SYNC_STARTED', provider: 'rest' }, at)
    expect(state.currentStep).toBe('SYNCING')
    state = reduceOnboarding(state, { type: 'INITIAL_SYNC_SUCCEEDED' }, at)
    expect(state).toMatchObject({
      currentStep: 'READY',
      connectionCompleted: true,
      mappingCompleted: true,
      statusesCompleted: true,
      initialSyncCompleted: true,
      selectedProvider: 'rest',
    })
    expect(state.completedAt).toBe(at)
  })

  it('is idempotent and never moves backwards after ready', () => {
    let state = initialOnboardingProgress('ws_1', at)
    state = reduceOnboarding(state, { type: 'INITIAL_SYNC_SUCCEEDED' }, at)
    const replay = reduceOnboarding(
      state,
      { type: 'PROVIDER_SELECTED', provider: 'other' },
      '2026-09-29T11:00:00.000Z',
    )
    expect(replay.currentStep).toBe('READY')
    expect(replay.completedAt).toBe(at)
  })
})
