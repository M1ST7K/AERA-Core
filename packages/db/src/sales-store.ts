import {
  canonicalizeSalesRecord,
  pageSalesRecords,
  type SalesKind,
  type SalesRecord,
  type SalesWriter,
} from '@aera/domain'
import { and, eq } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import {
  salesCallTasks,
  salesCalls,
  salesChatMessages,
  salesConversations,
  salesEnrollments,
  salesExclusions,
  salesFieldValues,
  salesForecastCommitItems,
  salesForecastCommits,
  salesForecastItems,
  salesGoals,
  salesIdempotency,
  salesMailboxMembers,
  salesMailboxes,
  salesMeetingUsers,
  salesMeetings,
  salesMessageAttachments,
  salesMessageUnresolved,
  salesMessages,
  salesPlaybookRuns,
  salesPlaybookSteps,
  salesPlaybooks,
  salesScoreRules,
  salesScores,
  salesSequenceSteps,
  salesSequences,
  salesTaskItems,
  salesTelephonyConfigs,
  salesTemplateVariables,
  salesTemplates,
} from './sales-schema'

const iso = (value: string): string => new Date(value).toISOString()

function textOf(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key]
  return typeof value === 'string' ? value : null
}

function intOf(payload: Record<string, unknown>, key: string): number | null {
  const value = payload[key]
  return typeof value === 'number' && Number.isInteger(value) ? value : null
}

function boolOf(payload: Record<string, unknown>, key: string): boolean {
  return payload[key] === true
}

function listOf(payload: Record<string, unknown>, key: string): string[] {
  const value = payload[key]
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function commonValues(workspaceId: string, record: SalesRecord) {
  return {
    workspaceId,
    id: record.id,
    status: record.status,
    ownerId: record.ownerId,
    subjectType: record.subjectType,
    subjectId: record.subjectId,
    currency: record.currency,
    amountMinor: record.amountMinor,
    periodStart: record.periodStart,
    periodEnd: record.periodEnd,
    searchText: record.searchText,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function shell(
  kind: SalesKind,
  row: {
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
  },
  payload: Record<string, unknown>,
): SalesRecord {
  return canonicalizeSalesRecord({
    id: row.id,
    kind,
    status: row.status,
    ownerId: row.ownerId,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    currency: row.currency,
    amountMinor: row.amountMinor,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    searchText: row.searchText,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    payload,
  })
}

function duplicate(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('duplicate key') || message.includes('23505')
}

async function insertOrExists(write: () => Promise<void>) {
  try {
    await write()
  } catch (error) {
    if (duplicate(error)) throw new Error('SALES_EXISTS', { cause: error })
    throw error
  }
}

function byParent<T>(rows: readonly T[], parent: (row: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>()
  for (const row of rows) {
    const key = parent(row)
    const list = grouped.get(key)
    if (list) list.push(row)
    else grouped.set(key, [row])
  }
  return grouped
}

async function loadAll(db: AeraDatabase, workspaceId: string): Promise<SalesRecord[]> {
  const mailboxes = await db
    .select()
    .from(salesMailboxes)
    .where(eq(salesMailboxes.workspaceId, workspaceId))
  const members = await db
    .select()
    .from(salesMailboxMembers)
    .where(eq(salesMailboxMembers.workspaceId, workspaceId))
  const templates = await db
    .select()
    .from(salesTemplates)
    .where(eq(salesTemplates.workspaceId, workspaceId))
  const variables = await db
    .select()
    .from(salesTemplateVariables)
    .where(eq(salesTemplateVariables.workspaceId, workspaceId))
  const exclusions = await db
    .select()
    .from(salesExclusions)
    .where(eq(salesExclusions.workspaceId, workspaceId))
  const messages = await db
    .select()
    .from(salesMessages)
    .where(eq(salesMessages.workspaceId, workspaceId))
  const unresolved = await db
    .select()
    .from(salesMessageUnresolved)
    .where(eq(salesMessageUnresolved.workspaceId, workspaceId))
  const attachments = await db
    .select()
    .from(salesMessageAttachments)
    .where(eq(salesMessageAttachments.workspaceId, workspaceId))
  const conversations = await db
    .select()
    .from(salesConversations)
    .where(eq(salesConversations.workspaceId, workspaceId))
  const chats = await db
    .select()
    .from(salesChatMessages)
    .where(eq(salesChatMessages.workspaceId, workspaceId))
  const telephony = await db
    .select()
    .from(salesTelephonyConfigs)
    .where(eq(salesTelephonyConfigs.workspaceId, workspaceId))
  const calls = await db.select().from(salesCalls).where(eq(salesCalls.workspaceId, workspaceId))
  const sequences = await db
    .select()
    .from(salesSequences)
    .where(eq(salesSequences.workspaceId, workspaceId))
  const steps = await db
    .select()
    .from(salesSequenceSteps)
    .where(eq(salesSequenceSteps.workspaceId, workspaceId))
  const enrollments = await db
    .select()
    .from(salesEnrollments)
    .where(eq(salesEnrollments.workspaceId, workspaceId))
  const tasks = await db
    .select()
    .from(salesTaskItems)
    .where(eq(salesTaskItems.workspaceId, workspaceId))
  const callTasks = await db
    .select()
    .from(salesCallTasks)
    .where(eq(salesCallTasks.workspaceId, workspaceId))
  const meetings = await db
    .select()
    .from(salesMeetings)
    .where(eq(salesMeetings.workspaceId, workspaceId))
  const meetingUsers = await db
    .select()
    .from(salesMeetingUsers)
    .where(eq(salesMeetingUsers.workspaceId, workspaceId))
  const playbooks = await db
    .select()
    .from(salesPlaybooks)
    .where(eq(salesPlaybooks.workspaceId, workspaceId))
  const playbookSteps = await db
    .select()
    .from(salesPlaybookSteps)
    .where(eq(salesPlaybookSteps.workspaceId, workspaceId))
  const runs = await db
    .select()
    .from(salesPlaybookRuns)
    .where(eq(salesPlaybookRuns.workspaceId, workspaceId))
  const fields = await db
    .select()
    .from(salesFieldValues)
    .where(eq(salesFieldValues.workspaceId, workspaceId))
  const rules = await db
    .select()
    .from(salesScoreRules)
    .where(eq(salesScoreRules.workspaceId, workspaceId))
  const scores = await db.select().from(salesScores).where(eq(salesScores.workspaceId, workspaceId))
  const goals = await db.select().from(salesGoals).where(eq(salesGoals.workspaceId, workspaceId))
  const forecastItems = await db
    .select()
    .from(salesForecastItems)
    .where(eq(salesForecastItems.workspaceId, workspaceId))
  const commits = await db
    .select()
    .from(salesForecastCommits)
    .where(eq(salesForecastCommits.workspaceId, workspaceId))
  const commitItems = await db
    .select()
    .from(salesForecastCommitItems)
    .where(eq(salesForecastCommitItems.workspaceId, workspaceId))
  const idempotency = await db
    .select()
    .from(salesIdempotency)
    .where(eq(salesIdempotency.workspaceId, workspaceId))

  const membersByMailbox = byParent(members, (row) => row.mailboxId)
  const variablesByTemplate = byParent(variables, (row) => row.templateId)
  const unresolvedByMessage = byParent(unresolved, (row) => row.messageId)
  const attachmentsByMessage = byParent(attachments, (row) => row.messageId)
  const usersByMeeting = byParent(meetingUsers, (row) => row.meetingId)
  const stepsByPlaybook = byParent(playbookSteps, (row) => row.playbookId)
  const itemsByCommit = byParent(commitItems, (row) => row.commitId)
  const names = (rows: { position: number; name: string }[] | undefined) =>
    [...(rows ?? [])].sort((a, b) => a.position - b.position).map((row) => row.name)

  const records: SalesRecord[] = []
  for (const row of mailboxes) {
    const people = [...(membersByMailbox.get(row.id) ?? [])].sort((a, b) => a.position - b.position)
    records.push(
      shell('mailbox', row, {
        name: row.name,
        scope: row.scope,
        address: row.address,
        memberUserIds: people.map((person) => person.userId),
        signature: row.signature,
      }),
    )
  }
  for (const row of templates) {
    records.push(
      shell('template', row, {
        name: row.name,
        templateKind: row.templateKind,
        body: row.body,
        variables: names(variablesByTemplate.get(row.id)),
      }),
    )
  }
  for (const row of exclusions) {
    records.push(shell('exclusion', row, { address: row.address, reason: row.reason }))
  }
  for (const row of messages) {
    const files = [...(attachmentsByMessage.get(row.id) ?? [])].sort(
      (a, b) => a.position - b.position,
    )
    records.push(
      shell('message', row, {
        mailboxId: row.mailboxId,
        to: row.recipient,
        subject: row.subject,
        body: row.body,
        threadId: row.threadId,
        templateId: row.templateId,
        unresolved: names(unresolvedByMessage.get(row.id)),
        failureReason: row.failureReason,
        acceptanceId: row.acceptanceId,
        acceptedAt: row.acceptedAt,
        attachments: files.map((file) => ({
          name: file.name,
          byteSize: file.byteSize,
          digest: file.digest,
        })),
        sequenceEnrollmentId: row.sequenceEnrollmentId,
      }),
    )
  }
  for (const row of conversations) {
    records.push(
      shell('conversation', row, {
        channel: row.channel,
        assigneeUserId: row.assigneeUserId,
        autoCloseAfterMinutes: row.autoCloseAfterMinutes,
      }),
    )
  }
  for (const row of chats) {
    records.push(
      shell('chat_message', row, {
        conversationId: row.conversationId,
        body: row.body,
        direction: row.direction,
        delivery: row.delivery,
        acceptanceId: row.acceptanceId,
        acceptedAt: row.acceptedAt,
      }),
    )
  }
  for (const row of telephony) {
    records.push(
      shell('telephony_config', row, {
        displayName: row.displayName,
        tokenHash: row.tokenHash,
        channel: row.channel,
      }),
    )
  }
  for (const row of calls) {
    records.push(
      shell('call', row, {
        direction: row.direction,
        outcome: row.outcome,
        durationSeconds: row.durationSeconds,
        source: row.source,
        occurredAt: row.occurredAt,
      }),
    )
  }
  for (const row of sequences) {
    records.push(
      shell('sequence', row, {
        name: row.name,
        unenrollOnReply: row.unenrollOnReply,
        unenrollOnMeeting: row.unenrollOnMeeting,
      }),
    )
  }
  for (const row of steps) {
    records.push(
      shell('sequence_step', row, {
        sequenceId: row.sequenceId,
        position: row.position,
        stepKind: row.stepKind,
        delayMinutes: row.delayMinutes,
        body: row.body,
        templateId: row.templateId,
      }),
    )
  }
  for (const row of enrollments) {
    records.push(
      shell('enrollment', row, {
        sequenceId: row.sequenceId,
        mailboxId: row.mailboxId,
        nextStepPosition: row.nextStepPosition,
        nextDueAt: row.nextDueAt,
        unenrollReason: row.unenrollReason,
      }),
    )
  }
  for (const row of tasks) {
    records.push(shell('task_item', row, { body: row.body, enrollmentId: row.enrollmentId }))
  }
  for (const row of callTasks) {
    records.push(shell('call_task', row, { body: row.body, enrollmentId: row.enrollmentId }))
  }
  for (const row of meetings) {
    const users = usersByMeeting.get(row.id) ?? []
    const ordered = (role: string) =>
      users
        .filter((user) => user.role === role)
        .sort((a, b) => a.position - b.position)
        .map((user) => user.userId)
    records.push(
      shell('meeting', row, {
        kind: row.kind,
        title: row.title,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        participantUserIds: ordered('participant'),
        roundRobinUserIds: ordered('round_robin'),
        reminderDueAt: row.reminderDueAt,
        reminderStatus: row.reminderStatus,
      }),
    )
  }
  for (const row of playbooks) {
    const stepsForBook = [...(stepsByPlaybook.get(row.id) ?? [])].sort(
      (a, b) => a.position - b.position,
    )
    records.push(
      shell('playbook', row, {
        name: row.name,
        steps: stepsForBook.map((step) => ({
          id: step.stepId,
          label: step.label,
          fieldKey: step.fieldKey,
        })),
      }),
    )
  }
  for (const row of runs) {
    records.push(
      shell('playbook_run', row, {
        playbookId: row.playbookId,
        stepId: row.stepId,
        fieldKey: row.fieldKey,
        before: row.beforeValue,
        after: row.afterValue,
      }),
    )
  }
  for (const row of fields) {
    records.push(
      shell('field_value', row, {
        fieldKey: row.fieldKey,
        value: row.value,
        playbookId: row.playbookId,
        stepId: row.stepId,
      }),
    )
  }
  for (const row of rules) {
    records.push(
      shell('score_rule', row, {
        target: row.target,
        name: row.name,
        points: row.points,
        whenField: row.whenField,
        whenEquals: row.whenEquals,
        uncertainty: row.uncertainty,
      }),
    )
  }
  for (const row of scores) {
    records.push(
      shell('score', row, {
        target: row.target,
        ruleId: row.ruleId,
        ruleName: row.ruleName,
        points: row.points,
        evidence: { field: row.evidenceField, observed: row.evidenceObserved },
        uncertainty: row.uncertainty,
        source: row.source,
        availability: row.availability,
      }),
    )
  }
  for (const row of goals) {
    records.push(shell('goal', row, { scope: row.scope, name: row.name, metric: row.metric }))
  }
  for (const row of forecastItems) {
    records.push(
      shell('forecast_item', row, {
        stage: row.stage,
        category: row.category,
        coverage: row.coverage,
      }),
    )
  }
  for (const row of commits) {
    const ids = [...(itemsByCommit.get(row.id) ?? [])]
      .sort((a, b) => a.position - b.position)
      .map((item) => item.itemId)
    records.push(
      shell('forecast_commit', row, { note: row.note, itemIds: ids, category: row.category }),
    )
  }
  for (const row of idempotency) {
    let body: unknown = null
    if (row.responseBody !== null) {
      try {
        body = JSON.parse(row.responseBody) as unknown
      } catch {
        body = null
      }
    }
    records.push(
      shell('idempotency', row, { hash: row.requestHash, status: row.responseStatus, body }),
    )
  }
  return records
}

async function writeChildren(db: AeraDatabase, workspaceId: string, record: SalesRecord) {
  const payload = record.payload
  if (record.kind === 'mailbox') {
    const members = listOf(payload, 'memberUserIds')
    if (members.length > 0) {
      await db.insert(salesMailboxMembers).values(
        members.map((userId, position) => ({
          workspaceId,
          mailboxId: record.id,
          position,
          userId,
        })),
      )
    }
  } else if (record.kind === 'template') {
    const variables = listOf(payload, 'variables')
    if (variables.length > 0) {
      await db.insert(salesTemplateVariables).values(
        variables.map((name, position) => ({
          workspaceId,
          templateId: record.id,
          position,
          name,
        })),
      )
    }
  } else if (record.kind === 'message') {
    const unresolved = listOf(payload, 'unresolved')
    if (unresolved.length > 0) {
      await db.insert(salesMessageUnresolved).values(
        unresolved.map((name, position) => ({
          workspaceId,
          messageId: record.id,
          position,
          name,
        })),
      )
    }
    const files = payload['attachments']
    if (Array.isArray(files) && files.length > 0) {
      await db.insert(salesMessageAttachments).values(
        files.flatMap((item, position) => {
          if (!item || typeof item !== 'object') return []
          const row = item as Record<string, unknown>
          const name = textOf(row, 'name')
          const digest = textOf(row, 'digest')
          const byteSize = intOf(row, 'byteSize')
          if (!name || !digest || byteSize === null) return []
          return [{ workspaceId, messageId: record.id, position, name, byteSize, digest }]
        }),
      )
    }
  } else if (record.kind === 'meeting') {
    const rows = [
      ...listOf(payload, 'participantUserIds').map((userId, position) => ({
        workspaceId,
        meetingId: record.id,
        role: 'participant',
        position,
        userId,
      })),
      ...listOf(payload, 'roundRobinUserIds').map((userId, position) => ({
        workspaceId,
        meetingId: record.id,
        role: 'round_robin',
        position,
        userId,
      })),
    ]
    if (rows.length > 0) await db.insert(salesMeetingUsers).values(rows)
  } else if (record.kind === 'playbook') {
    const steps = payload['steps']
    if (Array.isArray(steps) && steps.length > 0) {
      await db.insert(salesPlaybookSteps).values(
        steps.flatMap((item, position) => {
          if (!item || typeof item !== 'object') return []
          const row = item as Record<string, unknown>
          const stepId = textOf(row, 'id')
          const label = textOf(row, 'label')
          const fieldKey = textOf(row, 'fieldKey')
          if (!stepId || !label || !fieldKey) return []
          return [{ workspaceId, playbookId: record.id, position, stepId, label, fieldKey }]
        }),
      )
    }
  } else if (record.kind === 'forecast_commit') {
    const itemIds = listOf(payload, 'itemIds')
    if (itemIds.length > 0) {
      await db.insert(salesForecastCommitItems).values(
        itemIds.map((itemId, position) => ({
          workspaceId,
          commitId: record.id,
          position,
          itemId,
        })),
      )
    }
  }
}

async function deleteChildren(db: AeraDatabase, workspaceId: string, record: SalesRecord) {
  if (record.kind === 'mailbox') {
    await db
      .delete(salesMailboxMembers)
      .where(
        and(
          eq(salesMailboxMembers.workspaceId, workspaceId),
          eq(salesMailboxMembers.mailboxId, record.id),
        ),
      )
  } else if (record.kind === 'template') {
    await db
      .delete(salesTemplateVariables)
      .where(
        and(
          eq(salesTemplateVariables.workspaceId, workspaceId),
          eq(salesTemplateVariables.templateId, record.id),
        ),
      )
  } else if (record.kind === 'message') {
    await db
      .delete(salesMessageUnresolved)
      .where(
        and(
          eq(salesMessageUnresolved.workspaceId, workspaceId),
          eq(salesMessageUnresolved.messageId, record.id),
        ),
      )
    await db
      .delete(salesMessageAttachments)
      .where(
        and(
          eq(salesMessageAttachments.workspaceId, workspaceId),
          eq(salesMessageAttachments.messageId, record.id),
        ),
      )
  } else if (record.kind === 'meeting') {
    await db
      .delete(salesMeetingUsers)
      .where(
        and(
          eq(salesMeetingUsers.workspaceId, workspaceId),
          eq(salesMeetingUsers.meetingId, record.id),
        ),
      )
  } else if (record.kind === 'playbook') {
    await db
      .delete(salesPlaybookSteps)
      .where(
        and(
          eq(salesPlaybookSteps.workspaceId, workspaceId),
          eq(salesPlaybookSteps.playbookId, record.id),
        ),
      )
  } else if (record.kind === 'forecast_commit') {
    await db
      .delete(salesForecastCommitItems)
      .where(
        and(
          eq(salesForecastCommitItems.workspaceId, workspaceId),
          eq(salesForecastCommitItems.commitId, record.id),
        ),
      )
  }
}

async function insertParent(db: AeraDatabase, workspaceId: string, record: SalesRecord) {
  const payload = record.payload
  const common = commonValues(workspaceId, record)
  switch (record.kind) {
    case 'mailbox':
      await db.insert(salesMailboxes).values({
        ...common,
        name: textOf(payload, 'name'),
        scope: textOf(payload, 'scope'),
        address: textOf(payload, 'address'),
        signature: textOf(payload, 'signature'),
      })
      return
    case 'template':
      await db.insert(salesTemplates).values({
        ...common,
        name: textOf(payload, 'name'),
        templateKind: textOf(payload, 'templateKind'),
        body: textOf(payload, 'body'),
      })
      return
    case 'exclusion':
      await db.insert(salesExclusions).values({
        ...common,
        address: textOf(payload, 'address'),
        reason: textOf(payload, 'reason'),
      })
      return
    case 'message':
      await db.insert(salesMessages).values({
        ...common,
        mailboxId: textOf(payload, 'mailboxId'),
        recipient: textOf(payload, 'to'),
        subject: textOf(payload, 'subject'),
        body: textOf(payload, 'body'),
        threadId: textOf(payload, 'threadId'),
        templateId: textOf(payload, 'templateId'),
        failureReason: textOf(payload, 'failureReason'),
        acceptanceId: textOf(payload, 'acceptanceId'),
        acceptedAt: textOf(payload, 'acceptedAt'),
        sequenceEnrollmentId: textOf(payload, 'sequenceEnrollmentId'),
      })
      return
    case 'conversation':
      await db.insert(salesConversations).values({
        ...common,
        channel: textOf(payload, 'channel'),
        assigneeUserId: textOf(payload, 'assigneeUserId'),
        autoCloseAfterMinutes: intOf(payload, 'autoCloseAfterMinutes'),
      })
      return
    case 'chat_message':
      await db.insert(salesChatMessages).values({
        ...common,
        conversationId: textOf(payload, 'conversationId'),
        body: textOf(payload, 'body'),
        direction: textOf(payload, 'direction'),
        delivery: textOf(payload, 'delivery'),
        acceptanceId: textOf(payload, 'acceptanceId'),
        acceptedAt: textOf(payload, 'acceptedAt'),
      })
      return
    case 'telephony_config':
      await db.insert(salesTelephonyConfigs).values({
        ...common,
        displayName: textOf(payload, 'displayName'),
        tokenHash: textOf(payload, 'tokenHash'),
        channel: textOf(payload, 'channel'),
      })
      return
    case 'call':
      await db.insert(salesCalls).values({
        ...common,
        direction: textOf(payload, 'direction'),
        outcome: textOf(payload, 'outcome'),
        durationSeconds: intOf(payload, 'durationSeconds'),
        source: textOf(payload, 'source'),
        occurredAt: textOf(payload, 'occurredAt'),
      })
      return
    case 'sequence':
      await db.insert(salesSequences).values({
        ...common,
        name: textOf(payload, 'name'),
        unenrollOnReply: boolOf(payload, 'unenrollOnReply'),
        unenrollOnMeeting: boolOf(payload, 'unenrollOnMeeting'),
      })
      return
    case 'sequence_step':
      await db.insert(salesSequenceSteps).values({
        ...common,
        sequenceId: textOf(payload, 'sequenceId'),
        position: intOf(payload, 'position'),
        stepKind: textOf(payload, 'stepKind'),
        delayMinutes: intOf(payload, 'delayMinutes'),
        body: textOf(payload, 'body'),
        templateId: textOf(payload, 'templateId'),
      })
      return
    case 'enrollment':
      await db.insert(salesEnrollments).values({
        ...common,
        sequenceId: textOf(payload, 'sequenceId'),
        mailboxId: textOf(payload, 'mailboxId'),
        nextStepPosition: intOf(payload, 'nextStepPosition'),
        nextDueAt: textOf(payload, 'nextDueAt'),
        unenrollReason: textOf(payload, 'unenrollReason'),
      })
      return
    case 'task_item':
      await db.insert(salesTaskItems).values({
        ...common,
        body: textOf(payload, 'body'),
        enrollmentId: textOf(payload, 'enrollmentId'),
      })
      return
    case 'call_task':
      await db.insert(salesCallTasks).values({
        ...common,
        body: textOf(payload, 'body'),
        enrollmentId: textOf(payload, 'enrollmentId'),
      })
      return
    case 'meeting':
      await db.insert(salesMeetings).values({
        ...common,
        kind: textOf(payload, 'kind'),
        title: textOf(payload, 'title'),
        startsAt: textOf(payload, 'startsAt'),
        endsAt: textOf(payload, 'endsAt'),
        reminderDueAt: textOf(payload, 'reminderDueAt'),
        reminderStatus: textOf(payload, 'reminderStatus'),
      })
      return
    case 'playbook':
      await db.insert(salesPlaybooks).values({ ...common, name: textOf(payload, 'name') })
      return
    case 'playbook_run':
      await db.insert(salesPlaybookRuns).values({
        ...common,
        playbookId: textOf(payload, 'playbookId'),
        stepId: textOf(payload, 'stepId'),
        fieldKey: textOf(payload, 'fieldKey'),
        beforeValue: textOf(payload, 'before'),
        afterValue: textOf(payload, 'after'),
      })
      return
    case 'field_value':
      await db.insert(salesFieldValues).values({
        ...common,
        fieldKey: textOf(payload, 'fieldKey'),
        value: textOf(payload, 'value'),
        playbookId: textOf(payload, 'playbookId'),
        stepId: textOf(payload, 'stepId'),
      })
      return
    case 'score_rule':
      await db.insert(salesScoreRules).values({
        ...common,
        target: textOf(payload, 'target'),
        name: textOf(payload, 'name'),
        points: intOf(payload, 'points'),
        whenField: textOf(payload, 'whenField'),
        whenEquals: textOf(payload, 'whenEquals'),
        uncertainty: textOf(payload, 'uncertainty'),
      })
      return
    case 'score': {
      const evidence = payload['evidence']
      const row =
        evidence && typeof evidence === 'object' ? (evidence as Record<string, unknown>) : {}
      await db.insert(salesScores).values({
        ...common,
        target: textOf(payload, 'target'),
        ruleId: textOf(payload, 'ruleId'),
        ruleName: textOf(payload, 'ruleName'),
        points: intOf(payload, 'points'),
        evidenceField: textOf(row, 'field'),
        evidenceObserved: textOf(row, 'observed'),
        uncertainty: textOf(payload, 'uncertainty'),
        source: textOf(payload, 'source'),
        availability: textOf(payload, 'availability'),
      })
      return
    }
    case 'goal':
      await db.insert(salesGoals).values({
        ...common,
        scope: textOf(payload, 'scope'),
        name: textOf(payload, 'name'),
        metric: textOf(payload, 'metric'),
      })
      return
    case 'forecast_item':
      await db.insert(salesForecastItems).values({
        ...common,
        stage: textOf(payload, 'stage'),
        category: textOf(payload, 'category'),
        coverage: textOf(payload, 'coverage'),
      })
      return
    case 'forecast_commit':
      await db.insert(salesForecastCommits).values({
        ...common,
        note: textOf(payload, 'note'),
        category: textOf(payload, 'category'),
      })
      return
    case 'idempotency':
      await db.insert(salesIdempotency).values({
        ...common,
        requestHash: textOf(payload, 'hash'),
        responseStatus: intOf(payload, 'status'),
        responseBody: JSON.stringify(payload['body'] ?? null),
      })
      return
    default: {
      const exhaustive: never = record.kind
      throw new Error(`SALES_KIND_${String(exhaustive)}`)
    }
  }
}

async function replaceParent(db: AeraDatabase, workspaceId: string, record: SalesRecord) {
  const payload = record.payload
  const common = commonValues(workspaceId, record)
  const changed = async (rows: { id: string }[]) => {
    if (rows.length === 0) throw new Error('SALES_MISSING')
  }
  switch (record.kind) {
    case 'mailbox':
      await changed(
        await db
          .update(salesMailboxes)
          .set({
            ...common,
            name: textOf(payload, 'name'),
            scope: textOf(payload, 'scope'),
            address: textOf(payload, 'address'),
            signature: textOf(payload, 'signature'),
          })
          .where(and(eq(salesMailboxes.workspaceId, workspaceId), eq(salesMailboxes.id, record.id)))
          .returning({ id: salesMailboxes.id }),
      )
      return
    case 'template':
      await changed(
        await db
          .update(salesTemplates)
          .set({
            ...common,
            name: textOf(payload, 'name'),
            templateKind: textOf(payload, 'templateKind'),
            body: textOf(payload, 'body'),
          })
          .where(and(eq(salesTemplates.workspaceId, workspaceId), eq(salesTemplates.id, record.id)))
          .returning({ id: salesTemplates.id }),
      )
      return
    case 'exclusion':
      await changed(
        await db
          .update(salesExclusions)
          .set({
            ...common,
            address: textOf(payload, 'address'),
            reason: textOf(payload, 'reason'),
          })
          .where(
            and(eq(salesExclusions.workspaceId, workspaceId), eq(salesExclusions.id, record.id)),
          )
          .returning({ id: salesExclusions.id }),
      )
      return
    case 'message':
      await changed(
        await db
          .update(salesMessages)
          .set({
            ...common,
            mailboxId: textOf(payload, 'mailboxId'),
            recipient: textOf(payload, 'to'),
            subject: textOf(payload, 'subject'),
            body: textOf(payload, 'body'),
            threadId: textOf(payload, 'threadId'),
            templateId: textOf(payload, 'templateId'),
            failureReason: textOf(payload, 'failureReason'),
            acceptanceId: textOf(payload, 'acceptanceId'),
            acceptedAt: textOf(payload, 'acceptedAt'),
            sequenceEnrollmentId: textOf(payload, 'sequenceEnrollmentId'),
          })
          .where(and(eq(salesMessages.workspaceId, workspaceId), eq(salesMessages.id, record.id)))
          .returning({ id: salesMessages.id }),
      )
      return
    case 'conversation':
      await changed(
        await db
          .update(salesConversations)
          .set({
            ...common,
            channel: textOf(payload, 'channel'),
            assigneeUserId: textOf(payload, 'assigneeUserId'),
            autoCloseAfterMinutes: intOf(payload, 'autoCloseAfterMinutes'),
          })
          .where(
            and(
              eq(salesConversations.workspaceId, workspaceId),
              eq(salesConversations.id, record.id),
            ),
          )
          .returning({ id: salesConversations.id }),
      )
      return
    case 'chat_message':
      await changed(
        await db
          .update(salesChatMessages)
          .set({
            ...common,
            conversationId: textOf(payload, 'conversationId'),
            body: textOf(payload, 'body'),
            direction: textOf(payload, 'direction'),
            delivery: textOf(payload, 'delivery'),
            acceptanceId: textOf(payload, 'acceptanceId'),
            acceptedAt: textOf(payload, 'acceptedAt'),
          })
          .where(
            and(
              eq(salesChatMessages.workspaceId, workspaceId),
              eq(salesChatMessages.id, record.id),
            ),
          )
          .returning({ id: salesChatMessages.id }),
      )
      return
    case 'telephony_config':
      await changed(
        await db
          .update(salesTelephonyConfigs)
          .set({
            ...common,
            displayName: textOf(payload, 'displayName'),
            tokenHash: textOf(payload, 'tokenHash'),
            channel: textOf(payload, 'channel'),
          })
          .where(
            and(
              eq(salesTelephonyConfigs.workspaceId, workspaceId),
              eq(salesTelephonyConfigs.id, record.id),
            ),
          )
          .returning({ id: salesTelephonyConfigs.id }),
      )
      return
    case 'call':
      await changed(
        await db
          .update(salesCalls)
          .set({
            ...common,
            direction: textOf(payload, 'direction'),
            outcome: textOf(payload, 'outcome'),
            durationSeconds: intOf(payload, 'durationSeconds'),
            source: textOf(payload, 'source'),
            occurredAt: textOf(payload, 'occurredAt'),
          })
          .where(and(eq(salesCalls.workspaceId, workspaceId), eq(salesCalls.id, record.id)))
          .returning({ id: salesCalls.id }),
      )
      return
    case 'sequence':
      await changed(
        await db
          .update(salesSequences)
          .set({
            ...common,
            name: textOf(payload, 'name'),
            unenrollOnReply: boolOf(payload, 'unenrollOnReply'),
            unenrollOnMeeting: boolOf(payload, 'unenrollOnMeeting'),
          })
          .where(and(eq(salesSequences.workspaceId, workspaceId), eq(salesSequences.id, record.id)))
          .returning({ id: salesSequences.id }),
      )
      return
    case 'sequence_step':
      await changed(
        await db
          .update(salesSequenceSteps)
          .set({
            ...common,
            sequenceId: textOf(payload, 'sequenceId'),
            position: intOf(payload, 'position'),
            stepKind: textOf(payload, 'stepKind'),
            delayMinutes: intOf(payload, 'delayMinutes'),
            body: textOf(payload, 'body'),
            templateId: textOf(payload, 'templateId'),
          })
          .where(
            and(
              eq(salesSequenceSteps.workspaceId, workspaceId),
              eq(salesSequenceSteps.id, record.id),
            ),
          )
          .returning({ id: salesSequenceSteps.id }),
      )
      return
    case 'enrollment':
      await changed(
        await db
          .update(salesEnrollments)
          .set({
            ...common,
            sequenceId: textOf(payload, 'sequenceId'),
            mailboxId: textOf(payload, 'mailboxId'),
            nextStepPosition: intOf(payload, 'nextStepPosition'),
            nextDueAt: textOf(payload, 'nextDueAt'),
            unenrollReason: textOf(payload, 'unenrollReason'),
          })
          .where(
            and(eq(salesEnrollments.workspaceId, workspaceId), eq(salesEnrollments.id, record.id)),
          )
          .returning({ id: salesEnrollments.id }),
      )
      return
    case 'task_item':
      await changed(
        await db
          .update(salesTaskItems)
          .set({
            ...common,
            body: textOf(payload, 'body'),
            enrollmentId: textOf(payload, 'enrollmentId'),
          })
          .where(and(eq(salesTaskItems.workspaceId, workspaceId), eq(salesTaskItems.id, record.id)))
          .returning({ id: salesTaskItems.id }),
      )
      return
    case 'call_task':
      await changed(
        await db
          .update(salesCallTasks)
          .set({
            ...common,
            body: textOf(payload, 'body'),
            enrollmentId: textOf(payload, 'enrollmentId'),
          })
          .where(and(eq(salesCallTasks.workspaceId, workspaceId), eq(salesCallTasks.id, record.id)))
          .returning({ id: salesCallTasks.id }),
      )
      return
    case 'meeting':
      await changed(
        await db
          .update(salesMeetings)
          .set({
            ...common,
            kind: textOf(payload, 'kind'),
            title: textOf(payload, 'title'),
            startsAt: textOf(payload, 'startsAt'),
            endsAt: textOf(payload, 'endsAt'),
            reminderDueAt: textOf(payload, 'reminderDueAt'),
            reminderStatus: textOf(payload, 'reminderStatus'),
          })
          .where(and(eq(salesMeetings.workspaceId, workspaceId), eq(salesMeetings.id, record.id)))
          .returning({ id: salesMeetings.id }),
      )
      return
    case 'playbook':
      await changed(
        await db
          .update(salesPlaybooks)
          .set({ ...common, name: textOf(payload, 'name') })
          .where(and(eq(salesPlaybooks.workspaceId, workspaceId), eq(salesPlaybooks.id, record.id)))
          .returning({ id: salesPlaybooks.id }),
      )
      return
    case 'playbook_run':
      await changed(
        await db
          .update(salesPlaybookRuns)
          .set({
            ...common,
            playbookId: textOf(payload, 'playbookId'),
            stepId: textOf(payload, 'stepId'),
            fieldKey: textOf(payload, 'fieldKey'),
            beforeValue: textOf(payload, 'before'),
            afterValue: textOf(payload, 'after'),
          })
          .where(
            and(
              eq(salesPlaybookRuns.workspaceId, workspaceId),
              eq(salesPlaybookRuns.id, record.id),
            ),
          )
          .returning({ id: salesPlaybookRuns.id }),
      )
      return
    case 'field_value':
      await changed(
        await db
          .update(salesFieldValues)
          .set({
            ...common,
            fieldKey: textOf(payload, 'fieldKey'),
            value: textOf(payload, 'value'),
            playbookId: textOf(payload, 'playbookId'),
            stepId: textOf(payload, 'stepId'),
          })
          .where(
            and(eq(salesFieldValues.workspaceId, workspaceId), eq(salesFieldValues.id, record.id)),
          )
          .returning({ id: salesFieldValues.id }),
      )
      return
    case 'score_rule':
      await changed(
        await db
          .update(salesScoreRules)
          .set({
            ...common,
            target: textOf(payload, 'target'),
            name: textOf(payload, 'name'),
            points: intOf(payload, 'points'),
            whenField: textOf(payload, 'whenField'),
            whenEquals: textOf(payload, 'whenEquals'),
            uncertainty: textOf(payload, 'uncertainty'),
          })
          .where(
            and(eq(salesScoreRules.workspaceId, workspaceId), eq(salesScoreRules.id, record.id)),
          )
          .returning({ id: salesScoreRules.id }),
      )
      return
    case 'score': {
      const evidence = payload['evidence']
      const row =
        evidence && typeof evidence === 'object' ? (evidence as Record<string, unknown>) : {}
      await changed(
        await db
          .update(salesScores)
          .set({
            ...common,
            target: textOf(payload, 'target'),
            ruleId: textOf(payload, 'ruleId'),
            ruleName: textOf(payload, 'ruleName'),
            points: intOf(payload, 'points'),
            evidenceField: textOf(row, 'field'),
            evidenceObserved: textOf(row, 'observed'),
            uncertainty: textOf(payload, 'uncertainty'),
            source: textOf(payload, 'source'),
            availability: textOf(payload, 'availability'),
          })
          .where(and(eq(salesScores.workspaceId, workspaceId), eq(salesScores.id, record.id)))
          .returning({ id: salesScores.id }),
      )
      return
    }
    case 'goal':
      await changed(
        await db
          .update(salesGoals)
          .set({
            ...common,
            scope: textOf(payload, 'scope'),
            name: textOf(payload, 'name'),
            metric: textOf(payload, 'metric'),
          })
          .where(and(eq(salesGoals.workspaceId, workspaceId), eq(salesGoals.id, record.id)))
          .returning({ id: salesGoals.id }),
      )
      return
    case 'forecast_item':
      await changed(
        await db
          .update(salesForecastItems)
          .set({
            ...common,
            stage: textOf(payload, 'stage'),
            category: textOf(payload, 'category'),
            coverage: textOf(payload, 'coverage'),
          })
          .where(
            and(
              eq(salesForecastItems.workspaceId, workspaceId),
              eq(salesForecastItems.id, record.id),
            ),
          )
          .returning({ id: salesForecastItems.id }),
      )
      return
    case 'forecast_commit':
      await changed(
        await db
          .update(salesForecastCommits)
          .set({ ...common, note: textOf(payload, 'note'), category: textOf(payload, 'category') })
          .where(
            and(
              eq(salesForecastCommits.workspaceId, workspaceId),
              eq(salesForecastCommits.id, record.id),
            ),
          )
          .returning({ id: salesForecastCommits.id }),
      )
      return
    case 'idempotency':
      await changed(
        await db
          .update(salesIdempotency)
          .set({
            ...common,
            requestHash: textOf(payload, 'hash'),
            responseStatus: intOf(payload, 'status'),
            responseBody: JSON.stringify(payload['body'] ?? null),
          })
          .where(
            and(eq(salesIdempotency.workspaceId, workspaceId), eq(salesIdempotency.id, record.id)),
          )
          .returning({ id: salesIdempotency.id }),
      )
      return
    default: {
      const exhaustive: never = record.kind
      throw new Error(`SALES_KIND_${String(exhaustive)}`)
    }
  }
}

export function salesWriter(db: AeraDatabase, workspaceId: string): SalesWriter {
  return {
    async get(id) {
      const rows = await loadAll(db, workspaceId)
      return rows.find((row) => row.id === id) ?? null
    },
    async insert(record) {
      const stored = canonicalizeSalesRecord(record)
      await insertOrExists(async () => {
        await insertParent(db, workspaceId, stored)
        await writeChildren(db, workspaceId, stored)
      })
    },
    async replace(record) {
      const stored = canonicalizeSalesRecord(record)
      await replaceParent(db, workspaceId, stored)
      await deleteChildren(db, workspaceId, stored)
      await writeChildren(db, workspaceId, stored)
    },
    async query(query) {
      return pageSalesRecords(await loadAll(db, workspaceId), query)
    },
  }
}
