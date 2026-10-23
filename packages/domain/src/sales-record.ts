import type { SalesKind, SalesRecord } from './sales-operations'

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null
}

function asBool(value: unknown): boolean {
  return value === true
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function asJson(value: unknown): unknown {
  if (value === undefined) return null
  try {
    return JSON.parse(JSON.stringify(value)) as unknown
  } catch {
    return null
  }
}

function attachments(value: unknown): { name: string; byteSize: number; digest: string }[] {
  if (!Array.isArray(value)) return []
  const rows: { name: string; byteSize: number; digest: string }[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const name = asString(row['name'])
    const digest = asString(row['digest'])
    const byteSize = asInt(row['byteSize'])
    if (!name || !digest || byteSize === null) continue
    rows.push({ name, byteSize, digest })
  }
  return rows
}

function playbookSteps(value: unknown): { id: string; label: string; fieldKey: string }[] {
  if (!Array.isArray(value)) return []
  const rows: { id: string; label: string; fieldKey: string }[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const id = asString(row['id'])
    const label = asString(row['label'])
    const fieldKey = asString(row['fieldKey'])
    if (!id || !label || !fieldKey) continue
    rows.push({ id, label, fieldKey })
  }
  return rows
}

function evidence(value: unknown): { field: string | null; observed: string | null } {
  if (!value || typeof value !== 'object') return { field: null, observed: null }
  const row = value as Record<string, unknown>
  return { field: asString(row['field']), observed: asString(row['observed']) }
}

/** Column shape shared by both stores. Unknown payload keys, including recordings, are dropped. */
export function canonicalSalesPayload(
  kind: SalesKind,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  switch (kind) {
    case 'mailbox':
      return {
        name: asString(payload['name']),
        scope: asString(payload['scope']),
        address: asString(payload['address']),
        memberUserIds: asStringList(payload['memberUserIds']),
        signature: asString(payload['signature']),
      }
    case 'template':
      return {
        name: asString(payload['name']),
        templateKind: asString(payload['templateKind']),
        body: asString(payload['body']),
        variables: asStringList(payload['variables']),
      }
    case 'exclusion':
      return { address: asString(payload['address']), reason: asString(payload['reason']) }
    case 'message':
      return {
        mailboxId: asString(payload['mailboxId']),
        to: asString(payload['to']),
        subject: asString(payload['subject']),
        body: asString(payload['body']),
        threadId: asString(payload['threadId']),
        templateId: asString(payload['templateId']),
        unresolved: asStringList(payload['unresolved']),
        failureReason: asString(payload['failureReason']),
        acceptanceId: asString(payload['acceptanceId']),
        acceptedAt: asString(payload['acceptedAt']),
        attachments: attachments(payload['attachments']),
        sequenceEnrollmentId: asString(payload['sequenceEnrollmentId']),
      }
    case 'conversation':
      return {
        channel: asString(payload['channel']),
        assigneeUserId: asString(payload['assigneeUserId']),
        autoCloseAfterMinutes: asInt(payload['autoCloseAfterMinutes']),
      }
    case 'chat_message':
      return {
        conversationId: asString(payload['conversationId']),
        body: asString(payload['body']),
        direction: asString(payload['direction']),
        delivery: asString(payload['delivery']),
        acceptanceId: asString(payload['acceptanceId']),
        acceptedAt: asString(payload['acceptedAt']),
      }
    case 'telephony_config':
      return {
        displayName: asString(payload['displayName']),
        tokenHash: asString(payload['tokenHash']),
        channel: asString(payload['channel']),
      }
    case 'call':
      return {
        direction: asString(payload['direction']),
        outcome: asString(payload['outcome']),
        durationSeconds: asInt(payload['durationSeconds']),
        source: asString(payload['source']),
        occurredAt: asString(payload['occurredAt']),
      }
    case 'sequence':
      return {
        name: asString(payload['name']),
        unenrollOnReply: asBool(payload['unenrollOnReply']),
        unenrollOnMeeting: asBool(payload['unenrollOnMeeting']),
      }
    case 'sequence_step':
      return {
        sequenceId: asString(payload['sequenceId']),
        position: asInt(payload['position']),
        stepKind: asString(payload['stepKind']),
        delayMinutes: asInt(payload['delayMinutes']),
        body: asString(payload['body']),
        templateId: asString(payload['templateId']),
      }
    case 'enrollment':
      return {
        sequenceId: asString(payload['sequenceId']),
        mailboxId: asString(payload['mailboxId']),
        nextStepPosition: asInt(payload['nextStepPosition']),
        nextDueAt: asString(payload['nextDueAt']),
        unenrollReason: asString(payload['unenrollReason']),
      }
    case 'task_item':
    case 'call_task':
      return { body: asString(payload['body']), enrollmentId: asString(payload['enrollmentId']) }
    case 'meeting':
      return {
        kind: asString(payload['kind']),
        title: asString(payload['title']),
        startsAt: asString(payload['startsAt']),
        endsAt: asString(payload['endsAt']),
        participantUserIds: asStringList(payload['participantUserIds']),
        roundRobinUserIds: asStringList(payload['roundRobinUserIds']),
        reminderDueAt: asString(payload['reminderDueAt']),
        reminderStatus: asString(payload['reminderStatus']),
      }
    case 'playbook':
      return { name: asString(payload['name']), steps: playbookSteps(payload['steps']) }
    case 'playbook_run':
      return {
        playbookId: asString(payload['playbookId']),
        stepId: asString(payload['stepId']),
        fieldKey: asString(payload['fieldKey']),
        before: asString(payload['before']),
        after: asString(payload['after']),
      }
    case 'field_value':
      return {
        fieldKey: asString(payload['fieldKey']),
        value: asString(payload['value']),
        playbookId: asString(payload['playbookId']),
        stepId: asString(payload['stepId']),
      }
    case 'score_rule':
      return {
        target: asString(payload['target']),
        name: asString(payload['name']),
        points: asInt(payload['points']),
        whenField: asString(payload['whenField']),
        whenEquals: asString(payload['whenEquals']),
        uncertainty: asString(payload['uncertainty']),
      }
    case 'score':
      return {
        target: asString(payload['target']),
        ruleId: asString(payload['ruleId']),
        ruleName: asString(payload['ruleName']),
        points: asInt(payload['points']),
        evidence: evidence(payload['evidence']),
        uncertainty: asString(payload['uncertainty']),
        source: asString(payload['source']),
        availability: asString(payload['availability']),
      }
    case 'goal':
      return {
        scope: asString(payload['scope']),
        name: asString(payload['name']),
        metric: asString(payload['metric']),
      }
    case 'forecast_item':
      return {
        stage: asString(payload['stage']),
        category: asString(payload['category']),
        coverage: asString(payload['coverage']),
      }
    case 'forecast_commit':
      return {
        note: asString(payload['note']),
        itemIds: asStringList(payload['itemIds']),
        category: asString(payload['category']),
      }
    case 'idempotency':
      return {
        hash: asString(payload['hash']),
        status: asInt(payload['status']),
        body: asJson(payload['body']),
      }
    default: {
      const exhaustive: never = kind
      return exhaustive
    }
  }
}

export function canonicalizeSalesRecord(record: SalesRecord): SalesRecord {
  return { ...record, payload: canonicalSalesPayload(record.kind, record.payload) }
}
