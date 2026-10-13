import type { WorkspaceMembershipStatus, WorkspaceRole } from '@aera/domain'

export type TeamMemberDto = {
  membershipId: string
  userId: string
  role: WorkspaceRole
  status: WorkspaceMembershipStatus
  invitedAt: string | null
  joinedAt: string | null
  createdAt: string
  /** Identity is owned by Auth and may be unavailable for a durable membership row. */
  identity: {
    email: string
    displayName: string
  } | null
}

/**
 * Read-only workspace roster projection. `maxUsers` is exposed as the existing workspace
 * entitlement, but no "remaining seats" rule is inferred before invite/activation policy exists.
 */
export type TeamDto = {
  workspaceId: string
  maxUsers: number
  counts: {
    total: number
    active: number
    invited: number
    suspended: number
  }
  members: TeamMemberDto[]
}
