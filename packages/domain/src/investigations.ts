export const INVESTIGATION_STATUSES = ['open', 'resolved', 'archived'] as const
export type InvestigationStatus = (typeof INVESTIGATION_STATUSES)[number]

export const INVESTIGATION_TIMELINE_KINDS = [
  'created',
  'metadata_changed',
  'owner_changed',
  'participant_added',
  'participant_removed',
  'status_changed',
  'note_added',
  'signal_attached',
  'conclusion_recorded',
] as const
export type InvestigationTimelineKind = (typeof INVESTIGATION_TIMELINE_KINDS)[number]

export type Investigation = {
  id: string
  workspaceId: string
  title: string
  summary: string | null
  status: InvestigationStatus
  ownerUserId: string
  createdBy: string
  version: number
  createdAt: string
  updatedAt: string
  resolvedAt: string | null
  archivedAt: string | null
}

export type InvestigationParticipant = {
  workspaceId: string
  investigationId: string
  userId: string
  addedBy: string
  addedAt: string
}

/** Shallow JSON-safe timeline metadata. Rich payloads live in dedicated immutable snapshot rows. */
export type InvestigationTimelineDetailValue =
  | string
  | number
  | boolean
  | null
  | string[]

export type InvestigationTimelineEvent = {
  id: string
  workspaceId: string
  investigationId: string
  sequence: number
  kind: InvestigationTimelineKind
  actorUserId: string | null
  at: string
  details: Record<string, InvestigationTimelineDetailValue>
}

export class InvestigationTransitionError extends Error {
  constructor(
    readonly from: InvestigationStatus,
    readonly to: InvestigationStatus,
  ) {
    super(`Investigation transition ${from} -> ${to} is not allowed`)
    this.name = 'InvestigationTransitionError'
  }
}

export function canTransitionInvestigation(
  from: InvestigationStatus,
  to: InvestigationStatus,
): boolean {
  return (
    (from === 'open' && (to === 'resolved' || to === 'archived')) ||
    (from === 'resolved' && (to === 'open' || to === 'archived'))
  )
}

export function assertInvestigationTransition(
  from: InvestigationStatus,
  to: InvestigationStatus,
): void {
  if (!canTransitionInvestigation(from, to)) throw new InvestigationTransitionError(from, to)
}

export const investigationAllowsContribution = (status: InvestigationStatus): boolean =>
  status === 'open'

export const investigationAllowsManagement = (status: InvestigationStatus): boolean =>
  status !== 'archived'
