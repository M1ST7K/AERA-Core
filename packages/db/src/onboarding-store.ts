import type { TrialGrant, WorkspaceOnboarding } from '@aera/domain'
import { eq } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import { trialGrants, workspaceOnboarding } from './onboarding-schema'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function toOnboarding(row: typeof workspaceOnboarding.$inferSelect): WorkspaceOnboarding {
  return {
    workspaceId: row.workspaceId,
    granteeUserId: row.granteeUserId,
    stage: row.stage,
    firstBusinessConnectionId: row.firstBusinessConnectionId,
    activatedConnectionId: row.activatedConnectionId,
    activatedSyncJobId: row.activatedSyncJobId,
    firstIntegrationActivatedAt: isoOrNull(row.firstIntegrationActivatedAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function toTrialGrant(row: typeof trialGrants.$inferSelect): TrialGrant {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    granteeUserId: row.granteeUserId,
    trigger: 'FIRST_INTEGRATION_ACTIVATED',
    sourceConnectionId: row.sourceConnectionId,
    sourceSyncJobId: row.sourceSyncJobId,
    grantedAt: iso(row.grantedAt),
    expiresAt: iso(row.expiresAt),
  }
}

export interface OnboardingReader {
  getWorkspaceOnboarding(workspaceId: string): Promise<WorkspaceOnboarding | undefined>
  getTrialGrantForWorkspace(workspaceId: string): Promise<TrialGrant | undefined>
  getTrialGrantForGrantee(granteeUserId: string): Promise<TrialGrant | undefined>
}

/** Read side for the DB-owned onboarding/trial state machine implemented by migration 0015. */
export class DrizzleOnboardingReader implements OnboardingReader {
  constructor(private readonly db: AeraDatabase) {}

  async getWorkspaceOnboarding(workspaceId: string): Promise<WorkspaceOnboarding | undefined> {
    const [row] = await this.db
      .select()
      .from(workspaceOnboarding)
      .where(eq(workspaceOnboarding.workspaceId, workspaceId))
      .limit(1)
    return row ? toOnboarding(row) : undefined
  }

  async getTrialGrantForWorkspace(workspaceId: string): Promise<TrialGrant | undefined> {
    const [row] = await this.db
      .select()
      .from(trialGrants)
      .where(eq(trialGrants.workspaceId, workspaceId))
      .limit(1)
    return row ? toTrialGrant(row) : undefined
  }

  async getTrialGrantForGrantee(granteeUserId: string): Promise<TrialGrant | undefined> {
    const [row] = await this.db
      .select()
      .from(trialGrants)
      .where(eq(trialGrants.granteeUserId, granteeUserId))
      .limit(1)
    return row ? toTrialGrant(row) : undefined
  }
}
