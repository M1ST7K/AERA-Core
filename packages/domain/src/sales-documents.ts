export const SALES_KINDS = [
  'mailbox',
  'template',
  'exclusion',
  'message',
  'conversation',
  'chat_message',
  'telephony_config',
  'call',
  'sequence',
  'sequence_step',
  'enrollment',
  'task_item',
  'call_task',
  'meeting',
  'playbook',
  'playbook_run',
  'field_value',
  'score_rule',
  'score',
  'goal',
  'forecast_item',
  'forecast_commit',
  'idempotency',
] as const
export type SalesKind = (typeof SALES_KINDS)[number]

/** Columns shared by every sales table. Query and money read these directly. */
export type SalesMeta = {
  id: string
  status: string | null
  ownerId: string | null
  subjectType: string | null
  subjectId: string | null
  currency: string | null
  amountMinor: number | null
  periodStart: string | null
  periodEnd: string | null
  searchText: string
  createdAt: string
  updatedAt: string
}

export type MessageAttachment = { name: string; byteSize: number; digest: string }
export type PlaybookStep = { id: string; label: string; fieldKey: string }

export type MailboxDocument = SalesMeta & {
  kind: 'mailbox'
  name: string | null
  scope: string | null
  address: string | null
  memberUserIds: string[]
  signature: string | null
}

export type TemplateDocument = SalesMeta & {
  kind: 'template'
  name: string | null
  templateKind: string | null
  body: string | null
  variables: string[]
}

export type ExclusionDocument = SalesMeta & {
  kind: 'exclusion'
  address: string | null
  reason: string | null
}

export type MessageDocument = SalesMeta & {
  kind: 'message'
  mailboxId: string | null
  recipient: string | null
  subject: string | null
  body: string | null
  threadId: string | null
  templateId: string | null
  unresolved: string[]
  failureReason: string | null
  acceptanceId: string | null
  acceptedAt: string | null
  attachments: MessageAttachment[]
  sequenceEnrollmentId: string | null
}

export type ConversationDocument = SalesMeta & {
  kind: 'conversation'
  channel: string | null
  assigneeUserId: string | null
  autoCloseAfterMinutes: number | null
}

export type ChatMessageDocument = SalesMeta & {
  kind: 'chat_message'
  conversationId: string | null
  body: string | null
  direction: string | null
  delivery: string | null
  acceptanceId: string | null
  acceptedAt: string | null
}

export const CALL_RECORDING_LEGAL_BASES = ['consent', 'contract', 'legitimate_interest'] as const
export type CallRecordingLegalBasis = (typeof CALL_RECORDING_LEGAL_BASES)[number]

/** The owner's decision to analyse recordings that telephony sends; null = off. */
export type TelephonyRecordingAnalysis = {
  legalBasis: CallRecordingLegalBasis
  retentionDays: number
  /** When the owner confirmed that callers are told about recording and analysis. */
  noticeConfirmedAt: string
}

export type TelephonyConfigDocument = SalesMeta & {
  kind: 'telephony_config'
  displayName: string | null
  tokenHash: string | null
  channel: string | null
  recordingAnalysis: TelephonyRecordingAnalysis | null
}

export type CallDocument = SalesMeta & {
  kind: 'call'
  direction: string | null
  outcome: string | null
  durationSeconds: number | null
  source: string | null
  occurredAt: string | null
  /** The other party's number as a comparable key (`normalizePhone`); null when unknown. */
  phoneKey: string | null
}

export type SequenceDocument = SalesMeta & {
  kind: 'sequence'
  name: string | null
  unenrollOnReply: boolean
  unenrollOnMeeting: boolean
}

export type SequenceStepDocument = SalesMeta & {
  kind: 'sequence_step'
  sequenceId: string | null
  position: number | null
  stepKind: string | null
  delayMinutes: number | null
  body: string | null
  templateId: string | null
}

export type EnrollmentDocument = SalesMeta & {
  kind: 'enrollment'
  sequenceId: string | null
  mailboxId: string | null
  nextStepPosition: number | null
  nextDueAt: string | null
  unenrollReason: string | null
}

export type TaskItemDocument = SalesMeta & {
  kind: 'task_item'
  body: string | null
  enrollmentId: string | null
}

export type CallTaskDocument = SalesMeta & {
  kind: 'call_task'
  body: string | null
  enrollmentId: string | null
}

export type MeetingDocument = SalesMeta & {
  kind: 'meeting'
  meetingKind: string | null
  title: string | null
  startsAt: string | null
  endsAt: string | null
  participantUserIds: string[]
  roundRobinUserIds: string[]
  reminderDueAt: string | null
  reminderStatus: string | null
}

export type PlaybookDocument = SalesMeta & {
  kind: 'playbook'
  name: string | null
  steps: PlaybookStep[]
}

export type PlaybookRunDocument = SalesMeta & {
  kind: 'playbook_run'
  playbookId: string | null
  stepId: string | null
  fieldKey: string | null
  beforeValue: string | null
  afterValue: string | null
}

export type FieldValueDocument = SalesMeta & {
  kind: 'field_value'
  fieldKey: string | null
  value: string | null
  playbookId: string | null
  stepId: string | null
}

export type ScoreRuleDocument = SalesMeta & {
  kind: 'score_rule'
  target: string | null
  name: string | null
  points: number | null
  whenField: string | null
  whenEquals: string | null
  uncertainty: string | null
}

export type ScoreDocument = SalesMeta & {
  kind: 'score'
  target: string | null
  ruleId: string | null
  ruleName: string | null
  points: number | null
  evidenceField: string | null
  evidenceObserved: string | null
  uncertainty: string | null
  source: string | null
  availability: string | null
}

export type GoalDocument = SalesMeta & {
  kind: 'goal'
  scope: string | null
  name: string | null
  metric: string | null
}

export type ForecastItemDocument = SalesMeta & {
  kind: 'forecast_item'
  stage: string | null
  category: string | null
  coverage: string | null
}

export type ForecastCommitDocument = SalesMeta & {
  kind: 'forecast_commit'
  note: string | null
  itemIds: string[]
  category: string | null
}

export type IdempotencyDocument = SalesMeta & {
  kind: 'idempotency'
  requestHash: string | null
  responseStatus: number | null
  responseBody: unknown
}

export type SalesDocument =
  | MailboxDocument
  | TemplateDocument
  | ExclusionDocument
  | MessageDocument
  | ConversationDocument
  | ChatMessageDocument
  | TelephonyConfigDocument
  | CallDocument
  | SequenceDocument
  | SequenceStepDocument
  | EnrollmentDocument
  | TaskItemDocument
  | CallTaskDocument
  | MeetingDocument
  | PlaybookDocument
  | PlaybookRunDocument
  | FieldValueDocument
  | ScoreRuleDocument
  | ScoreDocument
  | GoalDocument
  | ForecastItemDocument
  | ForecastCommitDocument
  | IdempotencyDocument

export function salesMeta(
  now: string,
  patch: { id: string; searchText: string; createdAt?: string | undefined } & Partial<
    Omit<SalesMeta, 'id' | 'searchText' | 'createdAt' | 'updatedAt'>
  >,
): SalesMeta {
  return {
    id: patch.id,
    status: patch.status ?? null,
    ownerId: patch.ownerId ?? null,
    subjectType: patch.subjectType ?? null,
    subjectId: patch.subjectId ?? null,
    currency: patch.currency ?? null,
    amountMinor: patch.amountMinor === undefined ? null : patch.amountMinor,
    periodStart: patch.periodStart ?? null,
    periodEnd: patch.periodEnd ?? null,
    searchText: patch.searchText.toLowerCase(),
    createdAt: patch.createdAt ?? now,
    updatedAt: now,
  }
}

export function ofKind<K extends SalesKind>(
  rows: readonly SalesDocument[],
  kind: K,
): Extract<SalesDocument, { kind: K }>[] {
  return rows.filter((row): row is Extract<SalesDocument, { kind: K }> => row.kind === kind)
}
