import type { Investigation, InvestigationStatus, Period } from '@aera/domain'
import type { EvidenceItemDto, SignalDto } from './signals'

export type InvestigationSummaryDto = {
  id: string
  title: string
  summary: string | null
  status: InvestigationStatus
  ownerUserId: string
  version: number
  participantCount: number
  createdAt: string
  updatedAt: string
  resolvedAt: string | null
  archivedAt: string | null
}

export type InvestigationTimelineEventDto =
  | {
      id: string
      sequence: number
      kind: 'created'
      actorUserId: string | null
      at: string
      details: Record<string, never>
    }
  | {
      id: string
      sequence: number
      kind: 'metadata_changed'
      actorUserId: string | null
      at: string
      details: { changedFields: string[] }
    }
  | {
      id: string
      sequence: number
      kind: 'owner_changed'
      actorUserId: string | null
      at: string
      details: { fromUserId: string; toUserId: string }
    }
  | {
      id: string
      sequence: number
      kind: 'participant_added' | 'participant_removed'
      actorUserId: string | null
      at: string
      details: { userId: string }
    }
  | {
      id: string
      sequence: number
      kind: 'status_changed'
      actorUserId: string | null
      at: string
      details: { from: InvestigationStatus; to: InvestigationStatus }
    }
  | {
      id: string
      sequence: number
      kind: 'note_added'
      actorUserId: string | null
      at: string
      details: { text: string }
    }
  | {
      id: string
      sequence: number
      kind: 'signal_attached'
      actorUserId: string | null
      at: string
      details: { attachmentId: string; signalId: string }
    }
  | {
      id: string
      sequence: number
      kind: 'conclusion_recorded'
      actorUserId: string | null
      at: string
      details: { conclusion: string }
    }

export type InvestigationSignalAttachmentDto = {
  id: string
  timelineEventId: string
  attachedBy: string
  attachedAt: string
  signal: SignalDto
  evidence: EvidenceItemDto[]
}

export type InvestigationDto = {
  investigation: Investigation
  participantUserIds: string[]
  timeline: InvestigationTimelineEventDto[]
  signalAttachments: InvestigationSignalAttachmentDto[]
}

export type InvestigationsDto = { investigations: InvestigationSummaryDto[] }

export type CreateInvestigationDto = {
  title: string
  summary?: string | null
}

export type InvestigationMutationDto =
  | { type: 'metadata'; baseVersion: number; title?: string; summary?: string | null }
  | { type: 'owner'; baseVersion: number; ownerUserId: string }
  | { type: 'participant_add'; baseVersion: number; userId: string }
  | { type: 'participant_remove'; baseVersion: number; userId: string }
  | { type: 'resolve'; baseVersion: number; conclusion: string }
  | { type: 'reopen'; baseVersion: number }
  | { type: 'archive'; baseVersion: number }

export type InvestigationTimelineAppendDto =
  | { type: 'note'; baseVersion: number; text: string }
  | { type: 'signal'; baseVersion: number; signalId: string; period: Period }

export type InvestigationMutationResponseDto = {
  investigation: InvestigationDto
  replayed: boolean
}
