import { pageSalesRecords, salesMeta, type SalesDocument, type SalesWriter } from '@aera/domain'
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

function header(row: {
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
}) {
  return salesMeta(iso(row.updatedAt), {
    id: row.id,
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
  })
}

function columns(workspaceId: string, record: SalesDocument) {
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

async function loadAll(db: AeraDatabase, workspaceId: string): Promise<SalesDocument[]> {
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
  const records: SalesDocument[] = []
  for (const row of mailboxes) {
    const people = [...(membersByMailbox.get(row.id) ?? [])].sort((a, b) => a.position - b.position)
    records.push({
      ...header(row),
      kind: 'mailbox',
      name: row.name,
      scope: row.scope,
      address: row.address,
      memberUserIds: people.map((person) => person.userId),
      signature: row.signature,
    })
  }
  for (const row of templates) {
    records.push({
      ...header(row),
      kind: 'template',
      name: row.name,
      templateKind: row.templateKind,
      body: row.body,
      variables: names(variablesByTemplate.get(row.id)),
    })
  }
  for (const row of exclusions) {
    records.push({ ...header(row), kind: 'exclusion', address: row.address, reason: row.reason })
  }
  for (const row of messages) {
    const files = [...(attachmentsByMessage.get(row.id) ?? [])].sort(
      (a, b) => a.position - b.position,
    )
    records.push({
      ...header(row),
      kind: 'message',
      mailboxId: row.mailboxId,
      recipient: row.recipient,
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
    })
  }
  for (const row of conversations) {
    records.push({
      ...header(row),
      kind: 'conversation',
      channel: row.channel,
      assigneeUserId: row.assigneeUserId,
      autoCloseAfterMinutes: row.autoCloseAfterMinutes,
    })
  }
  for (const row of chats) {
    records.push({
      ...header(row),
      kind: 'chat_message',
      conversationId: row.conversationId,
      body: row.body,
      direction: row.direction,
      delivery: row.delivery,
      acceptanceId: row.acceptanceId,
      acceptedAt: row.acceptedAt,
    })
  }
  for (const row of telephony) {
    records.push({
      ...header(row),
      kind: 'telephony_config',
      displayName: row.displayName,
      tokenHash: row.tokenHash,
      channel: row.channel,
      recordingAnalysis: row.recordingAnalysis ?? null,
    })
  }
  for (const row of calls) {
    records.push({
      ...header(row),
      kind: 'call',
      direction: row.direction,
      outcome: row.outcome,
      durationSeconds: row.durationSeconds,
      source: row.source,
      occurredAt: row.occurredAt,
      phoneKey: row.phoneKey,
    })
  }
  for (const row of sequences) {
    records.push({
      ...header(row),
      kind: 'sequence',
      name: row.name,
      unenrollOnReply: row.unenrollOnReply,
      unenrollOnMeeting: row.unenrollOnMeeting,
    })
  }
  for (const row of steps) {
    records.push({
      ...header(row),
      kind: 'sequence_step',
      sequenceId: row.sequenceId,
      position: row.position,
      stepKind: row.stepKind,
      delayMinutes: row.delayMinutes,
      body: row.body,
      templateId: row.templateId,
    })
  }
  for (const row of enrollments) {
    records.push({
      ...header(row),
      kind: 'enrollment',
      sequenceId: row.sequenceId,
      mailboxId: row.mailboxId,
      nextStepPosition: row.nextStepPosition,
      nextDueAt: row.nextDueAt,
      unenrollReason: row.unenrollReason,
    })
  }
  for (const row of tasks) {
    records.push({
      ...header(row),
      kind: 'task_item',
      body: row.body,
      enrollmentId: row.enrollmentId,
    })
  }
  for (const row of callTasks) {
    records.push({
      ...header(row),
      kind: 'call_task',
      body: row.body,
      enrollmentId: row.enrollmentId,
    })
  }
  for (const row of meetings) {
    const users = usersByMeeting.get(row.id) ?? []
    const ordered = (role: string) =>
      users
        .filter((user) => user.role === role)
        .sort((a, b) => a.position - b.position)
        .map((user) => user.userId)
    records.push({
      ...header(row),
      kind: 'meeting',
      meetingKind: row.kind,
      title: row.title,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      participantUserIds: ordered('participant'),
      roundRobinUserIds: ordered('round_robin'),
      reminderDueAt: row.reminderDueAt,
      reminderStatus: row.reminderStatus,
    })
  }
  for (const row of playbooks) {
    const stepsForBook = [...(stepsByPlaybook.get(row.id) ?? [])].sort(
      (a, b) => a.position - b.position,
    )
    records.push({
      ...header(row),
      kind: 'playbook',
      name: row.name,
      steps: stepsForBook.map((step) => ({
        id: step.stepId,
        label: step.label,
        fieldKey: step.fieldKey,
      })),
    })
  }
  for (const row of runs) {
    records.push({
      ...header(row),
      kind: 'playbook_run',
      playbookId: row.playbookId,
      stepId: row.stepId,
      fieldKey: row.fieldKey,
      beforeValue: row.beforeValue,
      afterValue: row.afterValue,
    })
  }
  for (const row of fields) {
    records.push({
      ...header(row),
      kind: 'field_value',
      fieldKey: row.fieldKey,
      value: row.value,
      playbookId: row.playbookId,
      stepId: row.stepId,
    })
  }
  for (const row of rules) {
    records.push({
      ...header(row),
      kind: 'score_rule',
      target: row.target,
      name: row.name,
      points: row.points,
      whenField: row.whenField,
      whenEquals: row.whenEquals,
      uncertainty: row.uncertainty,
    })
  }
  for (const row of scores) {
    records.push({
      ...header(row),
      kind: 'score',
      target: row.target,
      ruleId: row.ruleId,
      ruleName: row.ruleName,
      points: row.points,
      evidenceField: row.evidenceField,
      evidenceObserved: row.evidenceObserved,
      uncertainty: row.uncertainty,
      source: row.source,
      availability: row.availability,
    })
  }
  for (const row of goals) {
    records.push({
      ...header(row),
      kind: 'goal',
      scope: row.scope,
      name: row.name,
      metric: row.metric,
    })
  }
  for (const row of forecastItems) {
    records.push({
      ...header(row),
      kind: 'forecast_item',
      stage: row.stage,
      category: row.category,
      coverage: row.coverage,
    })
  }
  for (const row of commits) {
    records.push({
      ...header(row),
      kind: 'forecast_commit',
      note: row.note,
      itemIds: [...(itemsByCommit.get(row.id) ?? [])]
        .sort((a, b) => a.position - b.position)
        .map((item) => item.itemId),
      category: row.category,
    })
  }
  for (const row of idempotency) {
    let responseBody: unknown = null
    if (row.responseBody !== null) {
      try {
        responseBody = JSON.parse(row.responseBody) as unknown
      } catch {
        responseBody = null
      }
    }
    records.push({
      ...header(row),
      kind: 'idempotency',
      requestHash: row.requestHash,
      responseStatus: row.responseStatus,
      responseBody,
    })
  }
  return records
}

async function writeChildren(db: AeraDatabase, workspaceId: string, record: SalesDocument) {
  if (record.kind === 'mailbox' && record.memberUserIds.length > 0) {
    await db.insert(salesMailboxMembers).values(
      record.memberUserIds.map((userId, position) => ({
        workspaceId,
        mailboxId: record.id,
        position,
        userId,
      })),
    )
  } else if (record.kind === 'template' && record.variables.length > 0) {
    await db.insert(salesTemplateVariables).values(
      record.variables.map((name, position) => ({
        workspaceId,
        templateId: record.id,
        position,
        name,
      })),
    )
  } else if (record.kind === 'message') {
    if (record.unresolved.length > 0) {
      await db.insert(salesMessageUnresolved).values(
        record.unresolved.map((name, position) => ({
          workspaceId,
          messageId: record.id,
          position,
          name,
        })),
      )
    }
    if (record.attachments.length > 0) {
      await db.insert(salesMessageAttachments).values(
        record.attachments.map((file, position) => ({
          workspaceId,
          messageId: record.id,
          position,
          name: file.name,
          byteSize: file.byteSize,
          digest: file.digest,
        })),
      )
    }
  } else if (record.kind === 'meeting') {
    const rows = [
      ...record.participantUserIds.map((userId, position) => ({
        workspaceId,
        meetingId: record.id,
        role: 'participant',
        position,
        userId,
      })),
      ...record.roundRobinUserIds.map((userId, position) => ({
        workspaceId,
        meetingId: record.id,
        role: 'round_robin',
        position,
        userId,
      })),
    ]
    if (rows.length > 0) await db.insert(salesMeetingUsers).values(rows)
  } else if (record.kind === 'playbook' && record.steps.length > 0) {
    await db.insert(salesPlaybookSteps).values(
      record.steps.map((step, position) => ({
        workspaceId,
        playbookId: record.id,
        position,
        stepId: step.id,
        label: step.label,
        fieldKey: step.fieldKey,
      })),
    )
  } else if (record.kind === 'forecast_commit' && record.itemIds.length > 0) {
    await db.insert(salesForecastCommitItems).values(
      record.itemIds.map((itemId, position) => ({
        workspaceId,
        commitId: record.id,
        position,
        itemId,
      })),
    )
  }
}

async function deleteChildren(db: AeraDatabase, workspaceId: string, record: SalesDocument) {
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

async function insertParent(db: AeraDatabase, workspaceId: string, record: SalesDocument) {
  const common = columns(workspaceId, record)
  switch (record.kind) {
    case 'mailbox':
      await db.insert(salesMailboxes).values({
        ...common,
        name: record.name,
        scope: record.scope,
        address: record.address,
        signature: record.signature,
      })
      return
    case 'template':
      await db.insert(salesTemplates).values({
        ...common,
        name: record.name,
        templateKind: record.templateKind,
        body: record.body,
      })
      return
    case 'exclusion':
      await db
        .insert(salesExclusions)
        .values({ ...common, address: record.address, reason: record.reason })
      return
    case 'message':
      await db.insert(salesMessages).values({
        ...common,
        mailboxId: record.mailboxId,
        recipient: record.recipient,
        subject: record.subject,
        body: record.body,
        threadId: record.threadId,
        templateId: record.templateId,
        failureReason: record.failureReason,
        acceptanceId: record.acceptanceId,
        acceptedAt: record.acceptedAt,
        sequenceEnrollmentId: record.sequenceEnrollmentId,
      })
      return
    case 'conversation':
      await db.insert(salesConversations).values({
        ...common,
        channel: record.channel,
        assigneeUserId: record.assigneeUserId,
        autoCloseAfterMinutes: record.autoCloseAfterMinutes,
      })
      return
    case 'chat_message':
      await db.insert(salesChatMessages).values({
        ...common,
        conversationId: record.conversationId,
        body: record.body,
        direction: record.direction,
        delivery: record.delivery,
        acceptanceId: record.acceptanceId,
        acceptedAt: record.acceptedAt,
      })
      return
    case 'telephony_config':
      await db.insert(salesTelephonyConfigs).values({
        ...common,
        displayName: record.displayName,
        tokenHash: record.tokenHash,
        channel: record.channel,
        recordingAnalysis: record.recordingAnalysis,
      })
      return
    case 'call':
      await db.insert(salesCalls).values({
        ...common,
        direction: record.direction,
        outcome: record.outcome,
        durationSeconds: record.durationSeconds,
        source: record.source,
        occurredAt: record.occurredAt,
        phoneKey: record.phoneKey,
      })
      return
    case 'sequence':
      await db.insert(salesSequences).values({
        ...common,
        name: record.name,
        unenrollOnReply: record.unenrollOnReply,
        unenrollOnMeeting: record.unenrollOnMeeting,
      })
      return
    case 'sequence_step':
      await db.insert(salesSequenceSteps).values({
        ...common,
        sequenceId: record.sequenceId,
        position: record.position,
        stepKind: record.stepKind,
        delayMinutes: record.delayMinutes,
        body: record.body,
        templateId: record.templateId,
      })
      return
    case 'enrollment':
      await db.insert(salesEnrollments).values({
        ...common,
        sequenceId: record.sequenceId,
        mailboxId: record.mailboxId,
        nextStepPosition: record.nextStepPosition,
        nextDueAt: record.nextDueAt,
        unenrollReason: record.unenrollReason,
      })
      return
    case 'task_item':
      await db
        .insert(salesTaskItems)
        .values({ ...common, body: record.body, enrollmentId: record.enrollmentId })
      return
    case 'call_task':
      await db
        .insert(salesCallTasks)
        .values({ ...common, body: record.body, enrollmentId: record.enrollmentId })
      return
    case 'meeting':
      await db.insert(salesMeetings).values({
        ...common,
        kind: record.meetingKind,
        title: record.title,
        startsAt: record.startsAt,
        endsAt: record.endsAt,
        reminderDueAt: record.reminderDueAt,
        reminderStatus: record.reminderStatus,
      })
      return
    case 'playbook':
      await db.insert(salesPlaybooks).values({ ...common, name: record.name })
      return
    case 'playbook_run':
      await db.insert(salesPlaybookRuns).values({
        ...common,
        playbookId: record.playbookId,
        stepId: record.stepId,
        fieldKey: record.fieldKey,
        beforeValue: record.beforeValue,
        afterValue: record.afterValue,
      })
      return
    case 'field_value':
      await db.insert(salesFieldValues).values({
        ...common,
        fieldKey: record.fieldKey,
        value: record.value,
        playbookId: record.playbookId,
        stepId: record.stepId,
      })
      return
    case 'score_rule':
      await db.insert(salesScoreRules).values({
        ...common,
        target: record.target,
        name: record.name,
        points: record.points,
        whenField: record.whenField,
        whenEquals: record.whenEquals,
        uncertainty: record.uncertainty,
      })
      return
    case 'score':
      await db.insert(salesScores).values({
        ...common,
        target: record.target,
        ruleId: record.ruleId,
        ruleName: record.ruleName,
        points: record.points,
        evidenceField: record.evidenceField,
        evidenceObserved: record.evidenceObserved,
        uncertainty: record.uncertainty,
        source: record.source,
        availability: record.availability,
      })
      return
    case 'goal':
      await db.insert(salesGoals).values({
        ...common,
        scope: record.scope,
        name: record.name,
        metric: record.metric,
      })
      return
    case 'forecast_item':
      await db.insert(salesForecastItems).values({
        ...common,
        stage: record.stage,
        category: record.category,
        coverage: record.coverage,
      })
      return
    case 'forecast_commit':
      await db
        .insert(salesForecastCommits)
        .values({ ...common, note: record.note, category: record.category })
      return
    case 'idempotency':
      await db.insert(salesIdempotency).values({
        ...common,
        requestHash: record.requestHash,
        responseStatus: record.responseStatus,
        responseBody: JSON.stringify(record.responseBody ?? null),
      })
      return
    default: {
      const exhaustive: never = record
      throw new Error(`SALES_KIND_${String(exhaustive)}`)
    }
  }
}

async function replaceParent(db: AeraDatabase, workspaceId: string, record: SalesDocument) {
  const common = columns(workspaceId, record)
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
            name: record.name,
            scope: record.scope,
            address: record.address,
            signature: record.signature,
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
            name: record.name,
            templateKind: record.templateKind,
            body: record.body,
          })
          .where(and(eq(salesTemplates.workspaceId, workspaceId), eq(salesTemplates.id, record.id)))
          .returning({ id: salesTemplates.id }),
      )
      return
    case 'exclusion':
      await changed(
        await db
          .update(salesExclusions)
          .set({ ...common, address: record.address, reason: record.reason })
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
            mailboxId: record.mailboxId,
            recipient: record.recipient,
            subject: record.subject,
            body: record.body,
            threadId: record.threadId,
            templateId: record.templateId,
            failureReason: record.failureReason,
            acceptanceId: record.acceptanceId,
            acceptedAt: record.acceptedAt,
            sequenceEnrollmentId: record.sequenceEnrollmentId,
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
            channel: record.channel,
            assigneeUserId: record.assigneeUserId,
            autoCloseAfterMinutes: record.autoCloseAfterMinutes,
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
            conversationId: record.conversationId,
            body: record.body,
            direction: record.direction,
            delivery: record.delivery,
            acceptanceId: record.acceptanceId,
            acceptedAt: record.acceptedAt,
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
            displayName: record.displayName,
            tokenHash: record.tokenHash,
            channel: record.channel,
            recordingAnalysis: record.recordingAnalysis,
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
            direction: record.direction,
            outcome: record.outcome,
            durationSeconds: record.durationSeconds,
            source: record.source,
            occurredAt: record.occurredAt,
            phoneKey: record.phoneKey,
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
            name: record.name,
            unenrollOnReply: record.unenrollOnReply,
            unenrollOnMeeting: record.unenrollOnMeeting,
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
            sequenceId: record.sequenceId,
            position: record.position,
            stepKind: record.stepKind,
            delayMinutes: record.delayMinutes,
            body: record.body,
            templateId: record.templateId,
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
            sequenceId: record.sequenceId,
            mailboxId: record.mailboxId,
            nextStepPosition: record.nextStepPosition,
            nextDueAt: record.nextDueAt,
            unenrollReason: record.unenrollReason,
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
          .set({ ...common, body: record.body, enrollmentId: record.enrollmentId })
          .where(and(eq(salesTaskItems.workspaceId, workspaceId), eq(salesTaskItems.id, record.id)))
          .returning({ id: salesTaskItems.id }),
      )
      return
    case 'call_task':
      await changed(
        await db
          .update(salesCallTasks)
          .set({ ...common, body: record.body, enrollmentId: record.enrollmentId })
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
            kind: record.meetingKind,
            title: record.title,
            startsAt: record.startsAt,
            endsAt: record.endsAt,
            reminderDueAt: record.reminderDueAt,
            reminderStatus: record.reminderStatus,
          })
          .where(and(eq(salesMeetings.workspaceId, workspaceId), eq(salesMeetings.id, record.id)))
          .returning({ id: salesMeetings.id }),
      )
      return
    case 'playbook':
      await changed(
        await db
          .update(salesPlaybooks)
          .set({ ...common, name: record.name })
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
            playbookId: record.playbookId,
            stepId: record.stepId,
            fieldKey: record.fieldKey,
            beforeValue: record.beforeValue,
            afterValue: record.afterValue,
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
            fieldKey: record.fieldKey,
            value: record.value,
            playbookId: record.playbookId,
            stepId: record.stepId,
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
            target: record.target,
            name: record.name,
            points: record.points,
            whenField: record.whenField,
            whenEquals: record.whenEquals,
            uncertainty: record.uncertainty,
          })
          .where(
            and(eq(salesScoreRules.workspaceId, workspaceId), eq(salesScoreRules.id, record.id)),
          )
          .returning({ id: salesScoreRules.id }),
      )
      return
    case 'score':
      await changed(
        await db
          .update(salesScores)
          .set({
            ...common,
            target: record.target,
            ruleId: record.ruleId,
            ruleName: record.ruleName,
            points: record.points,
            evidenceField: record.evidenceField,
            evidenceObserved: record.evidenceObserved,
            uncertainty: record.uncertainty,
            source: record.source,
            availability: record.availability,
          })
          .where(and(eq(salesScores.workspaceId, workspaceId), eq(salesScores.id, record.id)))
          .returning({ id: salesScores.id }),
      )
      return
    case 'goal':
      await changed(
        await db
          .update(salesGoals)
          .set({ ...common, scope: record.scope, name: record.name, metric: record.metric })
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
            stage: record.stage,
            category: record.category,
            coverage: record.coverage,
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
          .set({ ...common, note: record.note, category: record.category })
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
            requestHash: record.requestHash,
            responseStatus: record.responseStatus,
            responseBody: JSON.stringify(record.responseBody ?? null),
          })
          .where(
            and(eq(salesIdempotency.workspaceId, workspaceId), eq(salesIdempotency.id, record.id)),
          )
          .returning({ id: salesIdempotency.id }),
      )
      return
    default: {
      const exhaustive: never = record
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
      await insertOrExists(async () => {
        await insertParent(db, workspaceId, record)
        await writeChildren(db, workspaceId, record)
      })
    },
    async replace(record) {
      await replaceParent(db, workspaceId, record)
      await deleteChildren(db, workspaceId, record)
      await writeChildren(db, workspaceId, record)
    },
    async query(query) {
      return pageSalesRecords(await loadAll(db, workspaceId), query)
    },
  }
}
