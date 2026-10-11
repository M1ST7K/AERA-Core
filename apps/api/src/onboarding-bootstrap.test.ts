import type { AuthSessionDto } from '@aera/contracts'
import type { BootstrapWithOnboardingDto } from '@aera/contracts/bootstrap'
import type { OnboardingReader, TrialGrant, WorkspaceOnboarding } from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

const NOW = new Date('2026-10-11T18:00:00.000Z')

const onboarding: WorkspaceOnboarding = {
  workspaceId: DEMO_WORKSPACE_ID,
  granteeUserId: DEMO_USER_ID,
  stage: 'activated',
  firstBusinessConnectionId: 'conn_crm',
  activatedConnectionId: 'conn_crm',
  activatedSyncJobId: 'job_initial',
  firstIntegrationActivatedAt: '2026-10-11T17:00:00.000Z',
  createdAt: '2026-10-11T16:00:00.000Z',
  updatedAt: '2026-10-11T17:00:00.000Z',
}

const ownGrant = (expiresAt: string): TrialGrant => ({
  id: 'trial_demo',
  workspaceId: DEMO_WORKSPACE_ID,
  granteeUserId: DEMO_USER_ID,
  trigger: 'FIRST_INTEGRATION_ACTIVATED',
  sourceConnectionId: 'conn_crm',
  sourceSyncJobId: 'job_initial',
  grantedAt: '2026-10-11T17:00:00.000Z',
  expiresAt,
})

let workspaceGrant: TrialGrant | undefined = ownGrant('2026-10-18T17:00:00.000Z')
let granteeGrant: TrialGrant | undefined

const reader: OnboardingReader = {
  async getWorkspaceOnboarding(workspaceId) {
    return workspaceId === DEMO_WORKSPACE_ID ? onboarding : undefined
  },
  async getTrialGrantForWorkspace(workspaceId) {
    return workspaceId === DEMO_WORKSPACE_ID ? workspaceGrant : undefined
  },
  async getTrialGrantForGrantee(granteeUserId) {
    return granteeUserId === DEMO_USER_ID ? granteeGrant : undefined
  },
}

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let authorization: string

async function bootstrapDto(): Promise<BootstrapWithOnboardingDto> {
  const response = await ctx.app.request('/v1/bootstrap', {
    headers: { authorization },
  })
  expect(response.status).toBe(200)
  return (await response.json()) as BootstrapWithOnboardingDto
}

beforeAll(async () => {
  ctx = await bootstrapDemoApi({
    now: () => NOW,
    onboardingReader: reader,
  })
  const response = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  const session = (await response.json()) as AuthSessionDto
  authorization = `Bearer ${session.accessToken}`
})

describe('bootstrap onboarding projection', () => {
  it('projects the selected workspace active trial from server-owned state', async () => {
    workspaceGrant = ownGrant('2026-10-18T17:00:00.000Z')
    granteeGrant = undefined

    const dto = await bootstrapDto()
    expect(dto.onboarding?.workspace).toEqual(onboarding)
    expect(dto.onboarding?.trial.status).toBe('active')
    expect(dto.onboarding?.trial.grant?.id).toBe('trial_demo')
  })

  it('derives expiry from server time rather than client state', async () => {
    workspaceGrant = ownGrant('2026-10-11T17:59:59.000Z')
    granteeGrant = undefined

    const dto = await bootstrapDto()
    expect(dto.onboarding?.trial.status).toBe('expired')
    expect(dto.onboarding?.trial.grant?.workspaceId).toBe(DEMO_WORKSPACE_ID)
  })

  it('reports consumed_elsewhere without leaking another workspace grant', async () => {
    workspaceGrant = undefined
    granteeGrant = {
      ...ownGrant('2026-10-18T17:00:00.000Z'),
      id: 'trial_other',
      workspaceId: 'ws_other',
      sourceConnectionId: 'conn_other',
      sourceSyncJobId: 'job_other',
    }

    const dto = await bootstrapDto()
    expect(dto.onboarding?.trial.status).toBe('consumed_elsewhere')
    expect(dto.onboarding?.trial.grant).toBeNull()
    expect(JSON.stringify(dto.onboarding)).not.toContain('ws_other')
    expect(JSON.stringify(dto.onboarding)).not.toContain('trial_other')
  })
})
