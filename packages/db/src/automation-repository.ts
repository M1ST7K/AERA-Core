import { AsyncLocalStorage } from 'node:async_hooks'
import { and, asc, count, desc, eq, lte, or, sql, type SQL } from 'drizzle-orm'
import type { AnyPgTable } from 'drizzle-orm/pg-core'
import type { Attribution, FormField, FormLayoutItem, WorkflowDefinition } from '@aera/domain'
import {
  automationEnrollmentEvents,
  automationEnrollments,
  automationFormSubmissions,
  automationForms,
  automationIdempotency,
  automationLeads,
  automationOutbox,
  automationRoutingRules,
  automationRunSteps,
  automationRuns,
  automationSettings,
  automationTasks,
  automationWebhookSecrets,
  automationWorkflows,
  type OutboxAttempt,
} from './automation-schema'
import type { AeraDatabase } from './store'

export type LeadStatus = 'new' | 'accepted' | 'rejected' | 'assigned'
export type Direction = 'asc' | 'desc'

export type AutomationSettingsRow = { workspaceId: string; enabled: boolean; updatedAt: string }
export type FormRow = {
  id: string
  workspaceId: string
  name: string
  fields: FormField[]
  layout: FormLayoutItem[]
  requestedMap: 'lead' | 'contact' | 'company' | 'deal'
  workflowId: string | null
  publicId: string
  enabled: boolean
  createdAt: string
  updatedAt: string
}
export type SubmissionRow = {
  id: string
  workspaceId: string
  formId: string
  values: Record<string, string>
  attribution: Attribution
  consent: boolean
  leadId: string
  duplicate: boolean
  createdAt: string
}
export type LeadRow = {
  id: string
  workspaceId: string
  sourceType: string
  sourceName: string
  status: LeadStatus
  dedupKey: string
  assigneeId: string | null
  email: string | null
  phone: string | null
  name: string | null
  attribution: Attribution
  fields: Record<string, string>
  tags: string[]
  stage: string | null
  submissionId: string | null
  routingRuleId: string | null
  deletedAt: string | null
  createdAt: string
  updatedAt: string
}
export type RuleRow = {
  id: string
  workspaceId: string
  name: string
  enabled: boolean
  priority: number
  sourceType: string | null
  assigneeId: string | null
  workflowId: string | null
  createdAt: string
  updatedAt: string
}
export type WorkflowRow = {
  id: string
  workspaceId: string
  name: string
  enabled: boolean
  definition: WorkflowDefinition
  createdAt: string
  updatedAt: string
}
export type EnrollmentRow = {
  id: string
  workspaceId: string
  workflowId: string
  subjectType: string
  subjectId: string
  state: 'enrolled' | 'unenrolled'
  origin: string
  createdAt: string
  updatedAt: string
  endedAt: string | null
}
export type EnrollmentEventRow = {
  id: string
  workspaceId: string
  enrollmentId: string
  kind: 'enrolled' | 'unenrolled'
  actorId: string
  reason: string | null
  at: string
}
export type RunRow = {
  id: string
  workspaceId: string
  workflowId: string
  enrollmentId: string
  subjectType: string
  subjectId: string
  status: 'waiting' | 'succeeded' | 'failed'
  failureReason: string | null
  origin: string
  confirm: boolean
  correlationId: string | null
  resumeAt: string | null
  startedAt: string
  finishedAt: string | null
}
export type StepRow = {
  id: string
  workspaceId: string
  runId: string
  position: number
  actionId: string
  actionType: string
  status: 'queued' | 'succeeded' | 'failed' | 'waiting' | 'outbox_pending'
  failureReason: string | null
  retryCount: number
  branchId: string | null
  startedAt: string | null
  finishedAt: string | null
}
export type TaskRow = {
  id: string
  workspaceId: string
  title: string
  assigneeId: string | null
  leadId: string | null
  status: 'open' | 'done'
  runId: string | null
  createdAt: string
  updatedAt: string
}
export type OutboxRow = {
  id: string
  workspaceId: string
  kind: 'webhook' | 'email' | 'message'
  status: 'pending' | 'retrying' | 'succeeded' | 'failed'
  target: string
  bodyHash: string
  payload: string
  signed: boolean
  attempts: OutboxAttempt[]
  runId: string | null
  stepId: string | null
  createdAt: string
  updatedAt: string
}
export type IdempotencyRow = {
  workspaceId: string
  scope: string
  key: string
  requestHash: string
  statusCode: number
  response: Record<string, unknown>
  createdAt: string
}
export type Page<T> = { items: T[]; total: number }
export type PageQuery = { limit: number; offset: number; direction: Direction }

const iso = (value: string) => new Date(value).toISOString()
const isoOrNull = (value: string | null) => (value === null ? null : iso(value))

function pageOf<T>(rows: T[], query: PageQuery): Page<T> {
  return { total: rows.length, items: rows.slice(query.offset, query.offset + query.limit) }
}

function orderBy<T>(
  rows: T[],
  direction: Direction,
  value: (row: T) => string,
  id: (row: T) => string,
): T[] {
  const dir = direction === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    const left = value(a)
    const right = value(b)
    if (left < right) return -1 * dir
    if (left > right) return 1 * dir
    return id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0
  })
}

export interface AutomationRepository {
  lock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T>
  readSettings(workspaceId: string): Promise<AutomationSettingsRow | null>
  writeSettings(row: AutomationSettingsRow): Promise<void>
  insertForm(row: FormRow): Promise<void>
  updateForm(row: FormRow): Promise<void>
  getForm(workspaceId: string, id: string): Promise<FormRow | null>
  getFormByPublicId(publicId: string): Promise<FormRow | null>
  listForms(
    workspaceId: string,
    query: PageQuery & { sort: 'createdAt' | 'name' },
  ): Promise<Page<FormRow>>
  insertSubmission(row: SubmissionRow): Promise<void>
  listSubmissions(
    workspaceId: string,
    formId: string,
    query: PageQuery,
  ): Promise<Page<SubmissionRow>>
  insertLead(row: LeadRow): Promise<'created' | 'duplicate'>
  getLead(workspaceId: string, id: string): Promise<LeadRow | null>
  getLeadByDedup(workspaceId: string, dedupKey: string): Promise<LeadRow | null>
  updateLead(row: LeadRow): Promise<void>
  listLeads(
    workspaceId: string,
    query: PageQuery & { sort: 'createdAt' | 'status'; status?: string; sourceType?: string },
  ): Promise<Page<LeadRow>>
  countLeads(workspaceId: string): Promise<Record<LeadStatus, number> & { total: number }>
  insertRule(row: RuleRow): Promise<void>
  updateRule(row: RuleRow): Promise<void>
  listRules(workspaceId: string): Promise<RuleRow[]>
  getRule(workspaceId: string, id: string): Promise<RuleRow | null>
  insertWorkflow(row: WorkflowRow): Promise<void>
  updateWorkflow(row: WorkflowRow): Promise<void>
  getWorkflow(workspaceId: string, id: string): Promise<WorkflowRow | null>
  listWorkflows(
    workspaceId: string,
    query: PageQuery & { sort: 'createdAt' | 'name' },
  ): Promise<Page<WorkflowRow>>
  listSecrets(workflowId: string): Promise<Array<{ actionId: string; secret: string }>>
  upsertSecret(
    workspaceId: string,
    workflowId: string,
    actionId: string,
    secret: string,
  ): Promise<void>
  deleteSecret(workflowId: string, actionId: string): Promise<void>
  insertEnrollment(row: EnrollmentRow): Promise<'created' | 'duplicate'>
  updateEnrollment(row: EnrollmentRow): Promise<void>
  getEnrollment(workspaceId: string, id: string): Promise<EnrollmentRow | null>
  getActiveEnrollment(
    workspaceId: string,
    workflowId: string,
    subjectType: string,
    subjectId: string,
  ): Promise<EnrollmentRow | null>
  listEnrollments(
    workspaceId: string,
    workflowId: string | null,
    query: PageQuery,
  ): Promise<Page<EnrollmentRow>>
  insertEnrollmentEvent(row: EnrollmentEventRow): Promise<void>
  listEnrollmentEvents(workspaceId: string, enrollmentId: string): Promise<EnrollmentEventRow[]>
  insertRun(row: RunRow): Promise<void>
  updateRun(row: RunRow): Promise<void>
  getRun(workspaceId: string, id: string): Promise<RunRow | null>
  listRuns(workspaceId: string, workflowId: string | null, query: PageQuery): Promise<Page<RunRow>>
  listDueRuns(workspaceId: string, now: string, limit: number): Promise<RunRow[]>
  insertStep(row: StepRow): Promise<void>
  updateStep(row: StepRow): Promise<void>
  listSteps(runId: string): Promise<StepRow[]>
  insertTask(row: TaskRow): Promise<void>
  updateTask(row: TaskRow): Promise<void>
  getTask(workspaceId: string, id: string): Promise<TaskRow | null>
  listTasks(workspaceId: string, query: PageQuery): Promise<Page<TaskRow>>
  insertOutbox(row: OutboxRow): Promise<void>
  updateOutbox(row: OutboxRow): Promise<void>
  getOutbox(workspaceId: string, id: string): Promise<OutboxRow | null>
  listOutbox(workspaceId: string, query: PageQuery): Promise<Page<OutboxRow>>
  readIdempotency(workspaceId: string, scope: string, key: string): Promise<IdempotencyRow | null>
  insertIdempotency(row: IdempotencyRow): Promise<void>
}

const emptyCounts = (): Record<LeadStatus, number> & { total: number } => ({
  new: 0,
  accepted: 0,
  rejected: 0,
  assigned: 0,
  total: 0,
})

export class MemoryAutomationRepository implements AutomationRepository {
  private readonly tails = new Map<string, Promise<unknown>>()
  private readonly settings = new Map<string, AutomationSettingsRow>()
  private readonly forms: FormRow[] = []
  private readonly submissions: SubmissionRow[] = []
  private readonly leads: LeadRow[] = []
  private readonly rules: RuleRow[] = []
  private readonly workflows: WorkflowRow[] = []
  private readonly secrets: Array<{
    workspaceId: string
    workflowId: string
    actionId: string
    secret: string
  }> = []
  private readonly enrollments: EnrollmentRow[] = []
  private readonly events: EnrollmentEventRow[] = []
  private readonly runs: RunRow[] = []
  private readonly steps: StepRow[] = []
  private readonly tasks: TaskRow[] = []
  private readonly outbox: OutboxRow[] = []
  private readonly idempotency: IdempotencyRow[] = []

  async lock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(workspaceId) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    this.tails.set(
      workspaceId,
      run.then(
        () => undefined,
        () => undefined,
      ),
    )
    return run
  }

  async readSettings(workspaceId: string) {
    return this.settings.get(workspaceId) ?? null
  }
  async writeSettings(row: AutomationSettingsRow) {
    this.settings.set(row.workspaceId, row)
  }
  async insertForm(row: FormRow) {
    this.forms.push(row)
  }
  async updateForm(row: FormRow) {
    const index = this.forms.findIndex((item) => item.id === row.id)
    if (index >= 0) this.forms[index] = row
  }
  async getForm(workspaceId: string, id: string) {
    return this.forms.find((item) => item.workspaceId === workspaceId && item.id === id) ?? null
  }
  async getFormByPublicId(publicId: string) {
    return this.forms.find((item) => item.publicId === publicId) ?? null
  }
  async listForms(workspaceId: string, query: PageQuery & { sort: 'createdAt' | 'name' }) {
    const rows = orderBy(
      this.forms.filter((item) => item.workspaceId === workspaceId),
      query.direction,
      (item) => (query.sort === 'name' ? item.name : item.createdAt),
      (item) => item.id,
    )
    return pageOf(rows, query)
  }
  async insertSubmission(row: SubmissionRow) {
    this.submissions.push(row)
  }
  async listSubmissions(workspaceId: string, formId: string, query: PageQuery) {
    const rows = orderBy(
      this.submissions.filter((item) => item.workspaceId === workspaceId && item.formId === formId),
      query.direction,
      (item) => item.createdAt,
      (item) => item.id,
    )
    return pageOf(rows, query)
  }
  async insertLead(row: LeadRow) {
    if (
      this.leads.some(
        (item) => item.workspaceId === row.workspaceId && item.dedupKey === row.dedupKey,
      )
    )
      return 'duplicate' as const
    this.leads.push(row)
    return 'created' as const
  }
  async getLead(workspaceId: string, id: string) {
    return this.leads.find((item) => item.workspaceId === workspaceId && item.id === id) ?? null
  }
  async getLeadByDedup(workspaceId: string, dedupKey: string) {
    return (
      this.leads.find((item) => item.workspaceId === workspaceId && item.dedupKey === dedupKey) ??
      null
    )
  }
  async updateLead(row: LeadRow) {
    const index = this.leads.findIndex(
      (item) => item.id === row.id && item.workspaceId === row.workspaceId,
    )
    if (index >= 0) this.leads[index] = row
  }
  async listLeads(
    workspaceId: string,
    query: PageQuery & { sort: 'createdAt' | 'status'; status?: string; sourceType?: string },
  ) {
    const rows = orderBy(
      this.leads.filter(
        (item) =>
          item.workspaceId === workspaceId &&
          (query.status === undefined || item.status === query.status) &&
          (query.sourceType === undefined || item.sourceType === query.sourceType),
      ),
      query.direction,
      (item) => (query.sort === 'status' ? item.status : item.createdAt),
      (item) => item.id,
    )
    return pageOf(rows, query)
  }
  async countLeads(workspaceId: string) {
    const counts = emptyCounts()
    for (const lead of this.leads) {
      if (lead.workspaceId !== workspaceId) continue
      counts[lead.status] += 1
      counts.total += 1
    }
    return counts
  }
  async insertRule(row: RuleRow) {
    this.rules.push(row)
  }
  async updateRule(row: RuleRow) {
    const index = this.rules.findIndex((item) => item.id === row.id)
    if (index >= 0) this.rules[index] = row
  }
  async listRules(workspaceId: string) {
    return orderBy(
      this.rules.filter((item) => item.workspaceId === workspaceId),
      'desc',
      (item) => String(item.priority).padStart(8, '0'),
      (item) => item.id,
    )
  }
  async getRule(workspaceId: string, id: string) {
    return this.rules.find((item) => item.workspaceId === workspaceId && item.id === id) ?? null
  }
  async insertWorkflow(row: WorkflowRow) {
    this.workflows.push(row)
  }
  async updateWorkflow(row: WorkflowRow) {
    const index = this.workflows.findIndex((item) => item.id === row.id)
    if (index >= 0) this.workflows[index] = row
  }
  async getWorkflow(workspaceId: string, id: string) {
    return this.workflows.find((item) => item.workspaceId === workspaceId && item.id === id) ?? null
  }
  async listWorkflows(workspaceId: string, query: PageQuery & { sort: 'createdAt' | 'name' }) {
    const rows = orderBy(
      this.workflows.filter((item) => item.workspaceId === workspaceId),
      query.direction,
      (item) => (query.sort === 'name' ? item.name : item.createdAt),
      (item) => item.id,
    )
    return pageOf(rows, query)
  }
  async listSecrets(workflowId: string) {
    return this.secrets
      .filter((item) => item.workflowId === workflowId)
      .map((item) => ({ actionId: item.actionId, secret: item.secret }))
  }
  async upsertSecret(workspaceId: string, workflowId: string, actionId: string, secret: string) {
    const index = this.secrets.findIndex(
      (item) => item.workflowId === workflowId && item.actionId === actionId,
    )
    const row = { workspaceId, workflowId, actionId, secret }
    if (index >= 0) this.secrets[index] = row
    else this.secrets.push(row)
  }
  async deleteSecret(workflowId: string, actionId: string) {
    const index = this.secrets.findIndex(
      (item) => item.workflowId === workflowId && item.actionId === actionId,
    )
    if (index >= 0) this.secrets.splice(index, 1)
  }
  async insertEnrollment(row: EnrollmentRow) {
    if (
      row.state === 'enrolled' &&
      this.enrollments.some(
        (item) =>
          item.state === 'enrolled' &&
          item.workspaceId === row.workspaceId &&
          item.workflowId === row.workflowId &&
          item.subjectType === row.subjectType &&
          item.subjectId === row.subjectId,
      )
    )
      return 'duplicate' as const
    this.enrollments.push(row)
    return 'created' as const
  }
  async updateEnrollment(row: EnrollmentRow) {
    const index = this.enrollments.findIndex((item) => item.id === row.id)
    if (index >= 0) this.enrollments[index] = row
  }
  async getEnrollment(workspaceId: string, id: string) {
    return (
      this.enrollments.find((item) => item.workspaceId === workspaceId && item.id === id) ?? null
    )
  }
  async getActiveEnrollment(
    workspaceId: string,
    workflowId: string,
    subjectType: string,
    subjectId: string,
  ) {
    return (
      this.enrollments.find(
        (item) =>
          item.state === 'enrolled' &&
          item.workspaceId === workspaceId &&
          item.workflowId === workflowId &&
          item.subjectType === subjectType &&
          item.subjectId === subjectId,
      ) ?? null
    )
  }
  async listEnrollments(workspaceId: string, workflowId: string | null, query: PageQuery) {
    const rows = orderBy(
      this.enrollments.filter(
        (item) =>
          item.workspaceId === workspaceId &&
          (workflowId === null || item.workflowId === workflowId),
      ),
      query.direction,
      (item) => item.createdAt,
      (item) => item.id,
    )
    return pageOf(rows, query)
  }
  async insertEnrollmentEvent(row: EnrollmentEventRow) {
    this.events.push(row)
  }
  async listEnrollmentEvents(workspaceId: string, enrollmentId: string) {
    return orderBy(
      this.events.filter(
        (item) => item.workspaceId === workspaceId && item.enrollmentId === enrollmentId,
      ),
      'asc',
      (item) => item.at,
      (item) => item.id,
    )
  }
  async insertRun(row: RunRow) {
    this.runs.push(row)
  }
  async updateRun(row: RunRow) {
    const index = this.runs.findIndex((item) => item.id === row.id)
    if (index >= 0) this.runs[index] = row
  }
  async getRun(workspaceId: string, id: string) {
    return this.runs.find((item) => item.workspaceId === workspaceId && item.id === id) ?? null
  }
  async listRuns(workspaceId: string, workflowId: string | null, query: PageQuery) {
    const rows = orderBy(
      this.runs.filter(
        (item) =>
          item.workspaceId === workspaceId &&
          (workflowId === null || item.workflowId === workflowId),
      ),
      query.direction,
      (item) => item.startedAt,
      (item) => item.id,
    )
    return pageOf(rows, query)
  }
  async listDueRuns(workspaceId: string, now: string, limit: number) {
    return orderBy(
      this.runs.filter(
        (item) =>
          item.workspaceId === workspaceId &&
          item.status === 'waiting' &&
          (item.resumeAt === null || item.resumeAt <= now),
      ),
      'asc',
      (item) => item.resumeAt ?? '',
      (item) => item.id,
    ).slice(0, limit)
  }
  async insertStep(row: StepRow) {
    this.steps.push(row)
  }
  async updateStep(row: StepRow) {
    const index = this.steps.findIndex((item) => item.id === row.id)
    if (index >= 0) this.steps[index] = row
  }
  async listSteps(runId: string) {
    return this.steps.filter((item) => item.runId === runId).sort((a, b) => a.position - b.position)
  }
  async insertTask(row: TaskRow) {
    this.tasks.push(row)
  }
  async updateTask(row: TaskRow) {
    const index = this.tasks.findIndex((item) => item.id === row.id)
    if (index >= 0) this.tasks[index] = row
  }
  async getTask(workspaceId: string, id: string) {
    return this.tasks.find((item) => item.workspaceId === workspaceId && item.id === id) ?? null
  }
  async listTasks(workspaceId: string, query: PageQuery) {
    const rows = orderBy(
      this.tasks.filter((item) => item.workspaceId === workspaceId),
      query.direction,
      (item) => item.createdAt,
      (item) => item.id,
    )
    return pageOf(rows, query)
  }
  async insertOutbox(row: OutboxRow) {
    this.outbox.push(row)
  }
  async updateOutbox(row: OutboxRow) {
    const index = this.outbox.findIndex((item) => item.id === row.id)
    if (index >= 0) this.outbox[index] = row
  }
  async getOutbox(workspaceId: string, id: string) {
    return this.outbox.find((item) => item.workspaceId === workspaceId && item.id === id) ?? null
  }
  async listOutbox(workspaceId: string, query: PageQuery) {
    const rows = orderBy(
      this.outbox.filter((item) => item.workspaceId === workspaceId),
      query.direction,
      (item) => item.createdAt,
      (item) => item.id,
    )
    return pageOf(rows, query)
  }
  async readIdempotency(workspaceId: string, scope: string, key: string) {
    return (
      this.idempotency.find(
        (item) => item.workspaceId === workspaceId && item.scope === scope && item.key === key,
      ) ?? null
    )
  }
  async insertIdempotency(row: IdempotencyRow) {
    this.idempotency.push(row)
  }
}

type LeadDb = typeof automationLeads.$inferSelect

function leadFrom(row: LeadDb): LeadRow {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    sourceType: row.sourceType,
    sourceName: row.sourceName,
    status: row.status as LeadStatus,
    dedupKey: row.dedupKey,
    assigneeId: row.assigneeId,
    email: row.email,
    phone: row.phone,
    name: row.name,
    attribution: row.attribution,
    fields: row.fields,
    tags: row.tags,
    stage: row.stage,
    submissionId: row.submissionId,
    routingRuleId: row.routingRuleId,
    deletedAt: isoOrNull(row.deletedAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

export class DrizzleAutomationRepository implements AutomationRepository {
  private readonly tx = new AsyncLocalStorage<AeraDatabase>()

  constructor(private readonly db: AeraDatabase) {}

  private orm() {
    return this.tx.getStore() ?? this.db
  }

  async lock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    return this.db.transaction(async (transaction) => {
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtext(${workspaceId}))`)
      return this.tx.run(transaction as unknown as AeraDatabase, fn)
    })
  }

  async readSettings(workspaceId: string) {
    const row = await this.orm()
      .select()
      .from(automationSettings)
      .where(eq(automationSettings.workspaceId, workspaceId))
      .limit(1)
    const found = row[0]
    return found
      ? { workspaceId: found.workspaceId, enabled: found.enabled, updatedAt: iso(found.updatedAt) }
      : null
  }
  async writeSettings(row: AutomationSettingsRow) {
    await this.orm()
      .insert(automationSettings)
      .values(row)
      .onConflictDoUpdate({
        target: automationSettings.workspaceId,
        set: { enabled: row.enabled, updatedAt: row.updatedAt },
      })
  }
  async insertForm(row: FormRow) {
    await this.orm().insert(automationForms).values(row)
  }
  async updateForm(row: FormRow) {
    await this.orm().update(automationForms).set(row).where(eq(automationForms.id, row.id))
  }
  async getForm(workspaceId: string, id: string) {
    const rows = await this.orm()
      .select()
      .from(automationForms)
      .where(and(eq(automationForms.workspaceId, workspaceId), eq(automationForms.id, id)))
      .limit(1)
    const row = rows[0]
    if (!row) return null
    return {
      ...row,
      requestedMap: row.requestedMap as FormRow['requestedMap'],
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    }
  }
  async getFormByPublicId(publicId: string) {
    const rows = await this.orm()
      .select()
      .from(automationForms)
      .where(eq(automationForms.publicId, publicId))
      .limit(1)
    const row = rows[0]
    if (!row) return null
    return {
      ...row,
      requestedMap: row.requestedMap as FormRow['requestedMap'],
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    }
  }
  async listForms(workspaceId: string, query: PageQuery & { sort: 'createdAt' | 'name' }) {
    const where = eq(automationForms.workspaceId, workspaceId)
    const column = query.sort === 'name' ? automationForms.name : automationForms.createdAt
    const rows = await this.orm()
      .select()
      .from(automationForms)
      .where(where)
      .orderBy(query.direction === 'asc' ? asc(column) : desc(column), asc(automationForms.id))
      .limit(query.limit)
      .offset(query.offset)
    const total = await this.total(automationForms, where)
    return {
      total,
      items: rows.map((row) => ({
        ...row,
        requestedMap: row.requestedMap as FormRow['requestedMap'],
        createdAt: iso(row.createdAt),
        updatedAt: iso(row.updatedAt),
      })),
    }
  }
  async insertSubmission(row: SubmissionRow) {
    await this.orm().insert(automationFormSubmissions).values(row)
  }
  async listSubmissions(workspaceId: string, formId: string, query: PageQuery) {
    const where = and(
      eq(automationFormSubmissions.workspaceId, workspaceId),
      eq(automationFormSubmissions.formId, formId),
    )
    const rows = await this.orm()
      .select()
      .from(automationFormSubmissions)
      .where(where)
      .orderBy(
        query.direction === 'asc'
          ? asc(automationFormSubmissions.createdAt)
          : desc(automationFormSubmissions.createdAt),
        asc(automationFormSubmissions.id),
      )
      .limit(query.limit)
      .offset(query.offset)
    return {
      total: await this.total(automationFormSubmissions, where),
      items: rows.map((row) => ({ ...row, createdAt: iso(row.createdAt) })),
    }
  }
  async insertLead(row: LeadRow) {
    const inserted = await this.orm()
      .insert(automationLeads)
      .values(row)
      .onConflictDoNothing({ target: [automationLeads.workspaceId, automationLeads.dedupKey] })
      .returning({ id: automationLeads.id })
    return inserted.length > 0 ? 'created' : 'duplicate'
  }
  async getLead(workspaceId: string, id: string) {
    const rows = await this.orm()
      .select()
      .from(automationLeads)
      .where(and(eq(automationLeads.workspaceId, workspaceId), eq(automationLeads.id, id)))
      .limit(1)
    return rows[0] ? leadFrom(rows[0]) : null
  }
  async getLeadByDedup(workspaceId: string, dedupKey: string) {
    const rows = await this.orm()
      .select()
      .from(automationLeads)
      .where(
        and(eq(automationLeads.workspaceId, workspaceId), eq(automationLeads.dedupKey, dedupKey)),
      )
      .limit(1)
    return rows[0] ? leadFrom(rows[0]) : null
  }
  async updateLead(row: LeadRow) {
    await this.orm()
      .update(automationLeads)
      .set(row)
      .where(and(eq(automationLeads.workspaceId, row.workspaceId), eq(automationLeads.id, row.id)))
  }
  async listLeads(
    workspaceId: string,
    query: PageQuery & { sort: 'createdAt' | 'status'; status?: string; sourceType?: string },
  ) {
    const filters = [eq(automationLeads.workspaceId, workspaceId)]
    if (query.status) filters.push(eq(automationLeads.status, query.status))
    if (query.sourceType) filters.push(eq(automationLeads.sourceType, query.sourceType))
    const where = and(...filters)
    const column = query.sort === 'status' ? automationLeads.status : automationLeads.createdAt
    const rows = await this.orm()
      .select()
      .from(automationLeads)
      .where(where)
      .orderBy(query.direction === 'asc' ? asc(column) : desc(column), asc(automationLeads.id))
      .limit(query.limit)
      .offset(query.offset)
    return { total: await this.total(automationLeads, where), items: rows.map(leadFrom) }
  }
  async countLeads(workspaceId: string) {
    const rows = await this.orm()
      .select({ status: automationLeads.status, total: count() })
      .from(automationLeads)
      .where(eq(automationLeads.workspaceId, workspaceId))
      .groupBy(automationLeads.status)
    const counts = emptyCounts()
    for (const row of rows) {
      const status = row.status as LeadStatus
      counts[status] = Number(row.total)
      counts.total += Number(row.total)
    }
    return counts
  }
  async insertRule(row: RuleRow) {
    await this.orm().insert(automationRoutingRules).values(row)
  }
  async updateRule(row: RuleRow) {
    await this.orm()
      .update(automationRoutingRules)
      .set(row)
      .where(eq(automationRoutingRules.id, row.id))
  }
  async listRules(workspaceId: string) {
    const rows = await this.orm()
      .select()
      .from(automationRoutingRules)
      .where(eq(automationRoutingRules.workspaceId, workspaceId))
      .orderBy(desc(automationRoutingRules.priority), asc(automationRoutingRules.id))
    return rows.map((row) => ({
      ...row,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    }))
  }
  async getRule(workspaceId: string, id: string) {
    const rows = await this.orm()
      .select()
      .from(automationRoutingRules)
      .where(
        and(eq(automationRoutingRules.workspaceId, workspaceId), eq(automationRoutingRules.id, id)),
      )
      .limit(1)
    const row = rows[0]
    return row ? { ...row, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) } : null
  }
  async insertWorkflow(row: WorkflowRow) {
    await this.orm().insert(automationWorkflows).values(row)
  }
  async updateWorkflow(row: WorkflowRow) {
    await this.orm().update(automationWorkflows).set(row).where(eq(automationWorkflows.id, row.id))
  }
  async getWorkflow(workspaceId: string, id: string) {
    const rows = await this.orm()
      .select()
      .from(automationWorkflows)
      .where(and(eq(automationWorkflows.workspaceId, workspaceId), eq(automationWorkflows.id, id)))
      .limit(1)
    const row = rows[0]
    return row ? { ...row, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) } : null
  }
  async listWorkflows(workspaceId: string, query: PageQuery & { sort: 'createdAt' | 'name' }) {
    const where = eq(automationWorkflows.workspaceId, workspaceId)
    const column = query.sort === 'name' ? automationWorkflows.name : automationWorkflows.createdAt
    const rows = await this.orm()
      .select()
      .from(automationWorkflows)
      .where(where)
      .orderBy(query.direction === 'asc' ? asc(column) : desc(column), asc(automationWorkflows.id))
      .limit(query.limit)
      .offset(query.offset)
    return {
      total: await this.total(automationWorkflows, where),
      items: rows.map((row) => ({
        ...row,
        createdAt: iso(row.createdAt),
        updatedAt: iso(row.updatedAt),
      })),
    }
  }
  async listSecrets(workflowId: string) {
    const rows = await this.orm()
      .select()
      .from(automationWebhookSecrets)
      .where(eq(automationWebhookSecrets.workflowId, workflowId))
    return rows.map((row) => ({ actionId: row.actionId, secret: row.secret }))
  }
  async upsertSecret(workspaceId: string, workflowId: string, actionId: string, secret: string) {
    await this.orm()
      .insert(automationWebhookSecrets)
      .values({ workspaceId, workflowId, actionId, secret })
      .onConflictDoUpdate({
        target: [automationWebhookSecrets.workflowId, automationWebhookSecrets.actionId],
        set: { secret },
      })
  }
  async deleteSecret(workflowId: string, actionId: string) {
    await this.orm()
      .delete(automationWebhookSecrets)
      .where(
        and(
          eq(automationWebhookSecrets.workflowId, workflowId),
          eq(automationWebhookSecrets.actionId, actionId),
        ),
      )
  }
  async insertEnrollment(row: EnrollmentRow) {
    const inserted = await this.orm()
      .insert(automationEnrollments)
      .values(row)
      .onConflictDoNothing({
        target: [
          automationEnrollments.workspaceId,
          automationEnrollments.workflowId,
          automationEnrollments.subjectType,
          automationEnrollments.subjectId,
        ],
        where: sql`${automationEnrollments.state} = 'enrolled'`,
      })
      .returning({ id: automationEnrollments.id })
    return inserted.length > 0 ? 'created' : 'duplicate'
  }
  async updateEnrollment(row: EnrollmentRow) {
    await this.orm()
      .update(automationEnrollments)
      .set(row)
      .where(eq(automationEnrollments.id, row.id))
  }
  async getEnrollment(workspaceId: string, id: string) {
    const rows = await this.orm()
      .select()
      .from(automationEnrollments)
      .where(
        and(eq(automationEnrollments.workspaceId, workspaceId), eq(automationEnrollments.id, id)),
      )
      .limit(1)
    return rows[0] ? this.enrollment(rows[0]) : null
  }
  async getActiveEnrollment(
    workspaceId: string,
    workflowId: string,
    subjectType: string,
    subjectId: string,
  ) {
    const rows = await this.orm()
      .select()
      .from(automationEnrollments)
      .where(
        and(
          eq(automationEnrollments.workspaceId, workspaceId),
          eq(automationEnrollments.workflowId, workflowId),
          eq(automationEnrollments.subjectType, subjectType),
          eq(automationEnrollments.subjectId, subjectId),
          eq(automationEnrollments.state, 'enrolled'),
        ),
      )
      .limit(1)
    return rows[0] ? this.enrollment(rows[0]) : null
  }
  async listEnrollments(workspaceId: string, workflowId: string | null, query: PageQuery) {
    const filters = [eq(automationEnrollments.workspaceId, workspaceId)]
    if (workflowId) filters.push(eq(automationEnrollments.workflowId, workflowId))
    const where = and(...filters)
    const rows = await this.orm()
      .select()
      .from(automationEnrollments)
      .where(where)
      .orderBy(
        query.direction === 'asc'
          ? asc(automationEnrollments.createdAt)
          : desc(automationEnrollments.createdAt),
        asc(automationEnrollments.id),
      )
      .limit(query.limit)
      .offset(query.offset)
    return {
      total: await this.total(automationEnrollments, where),
      items: rows.map((row) => this.enrollment(row)),
    }
  }
  async insertEnrollmentEvent(row: EnrollmentEventRow) {
    await this.orm().insert(automationEnrollmentEvents).values(row)
  }
  async listEnrollmentEvents(workspaceId: string, enrollmentId: string) {
    const rows = await this.orm()
      .select()
      .from(automationEnrollmentEvents)
      .where(
        and(
          eq(automationEnrollmentEvents.workspaceId, workspaceId),
          eq(automationEnrollmentEvents.enrollmentId, enrollmentId),
        ),
      )
      .orderBy(asc(automationEnrollmentEvents.at), asc(automationEnrollmentEvents.id))
    return rows.map((row) => ({
      ...row,
      kind: row.kind as EnrollmentEventRow['kind'],
      at: iso(row.at),
    }))
  }
  async insertRun(row: RunRow) {
    await this.orm().insert(automationRuns).values(row)
  }
  async updateRun(row: RunRow) {
    await this.orm().update(automationRuns).set(row).where(eq(automationRuns.id, row.id))
  }
  async getRun(workspaceId: string, id: string) {
    const rows = await this.orm()
      .select()
      .from(automationRuns)
      .where(and(eq(automationRuns.workspaceId, workspaceId), eq(automationRuns.id, id)))
      .limit(1)
    return rows[0] ? this.run(rows[0]) : null
  }
  async listRuns(workspaceId: string, workflowId: string | null, query: PageQuery) {
    const filters = [eq(automationRuns.workspaceId, workspaceId)]
    if (workflowId) filters.push(eq(automationRuns.workflowId, workflowId))
    const where = and(...filters)
    const rows = await this.orm()
      .select()
      .from(automationRuns)
      .where(where)
      .orderBy(
        query.direction === 'asc' ? asc(automationRuns.startedAt) : desc(automationRuns.startedAt),
        asc(automationRuns.id),
      )
      .limit(query.limit)
      .offset(query.offset)
    return {
      total: await this.total(automationRuns, where),
      items: rows.map((row) => this.run(row)),
    }
  }
  async listDueRuns(workspaceId: string, now: string, limit: number) {
    const rows = await this.orm()
      .select()
      .from(automationRuns)
      .where(
        and(
          eq(automationRuns.workspaceId, workspaceId),
          eq(automationRuns.status, 'waiting'),
          or(lte(automationRuns.resumeAt, now), sql`${automationRuns.resumeAt} is null`),
        ),
      )
      .orderBy(asc(automationRuns.resumeAt), asc(automationRuns.id))
      .limit(limit)
    return rows.map((row) => this.run(row))
  }
  async insertStep(row: StepRow) {
    await this.orm().insert(automationRunSteps).values(row)
  }
  async updateStep(row: StepRow) {
    await this.orm().update(automationRunSteps).set(row).where(eq(automationRunSteps.id, row.id))
  }
  async listSteps(runId: string) {
    const rows = await this.orm()
      .select()
      .from(automationRunSteps)
      .where(eq(automationRunSteps.runId, runId))
      .orderBy(asc(automationRunSteps.position))
    return rows.map((row) => ({
      ...row,
      status: row.status as StepRow['status'],
      startedAt: isoOrNull(row.startedAt),
      finishedAt: isoOrNull(row.finishedAt),
    }))
  }
  async insertTask(row: TaskRow) {
    await this.orm().insert(automationTasks).values(row)
  }
  async updateTask(row: TaskRow) {
    await this.orm().update(automationTasks).set(row).where(eq(automationTasks.id, row.id))
  }
  async getTask(workspaceId: string, id: string) {
    const rows = await this.orm()
      .select()
      .from(automationTasks)
      .where(and(eq(automationTasks.workspaceId, workspaceId), eq(automationTasks.id, id)))
      .limit(1)
    const row = rows[0]
    return row
      ? {
          ...row,
          status: row.status as TaskRow['status'],
          createdAt: iso(row.createdAt),
          updatedAt: iso(row.updatedAt),
        }
      : null
  }
  async listTasks(workspaceId: string, query: PageQuery) {
    const where = eq(automationTasks.workspaceId, workspaceId)
    const rows = await this.orm()
      .select()
      .from(automationTasks)
      .where(where)
      .orderBy(
        query.direction === 'asc'
          ? asc(automationTasks.createdAt)
          : desc(automationTasks.createdAt),
        asc(automationTasks.id),
      )
      .limit(query.limit)
      .offset(query.offset)
    return {
      total: await this.total(automationTasks, where),
      items: rows.map((row) => ({
        ...row,
        status: row.status as TaskRow['status'],
        createdAt: iso(row.createdAt),
        updatedAt: iso(row.updatedAt),
      })),
    }
  }
  async insertOutbox(row: OutboxRow) {
    await this.orm().insert(automationOutbox).values(row)
  }
  async updateOutbox(row: OutboxRow) {
    await this.orm().update(automationOutbox).set(row).where(eq(automationOutbox.id, row.id))
  }
  async getOutbox(workspaceId: string, id: string) {
    const rows = await this.orm()
      .select()
      .from(automationOutbox)
      .where(and(eq(automationOutbox.workspaceId, workspaceId), eq(automationOutbox.id, id)))
      .limit(1)
    return rows[0] ? this.outboxRow(rows[0]) : null
  }
  async listOutbox(workspaceId: string, query: PageQuery) {
    const where = eq(automationOutbox.workspaceId, workspaceId)
    const rows = await this.orm()
      .select()
      .from(automationOutbox)
      .where(where)
      .orderBy(
        query.direction === 'asc'
          ? asc(automationOutbox.createdAt)
          : desc(automationOutbox.createdAt),
        asc(automationOutbox.id),
      )
      .limit(query.limit)
      .offset(query.offset)
    return {
      total: await this.total(automationOutbox, where),
      items: rows.map((row) => this.outboxRow(row)),
    }
  }
  async readIdempotency(workspaceId: string, scope: string, key: string) {
    const rows = await this.orm()
      .select()
      .from(automationIdempotency)
      .where(
        and(
          eq(automationIdempotency.workspaceId, workspaceId),
          eq(automationIdempotency.scope, scope),
          eq(automationIdempotency.key, key),
        ),
      )
      .limit(1)
    const row = rows[0]
    return row ? { ...row, createdAt: iso(row.createdAt) } : null
  }
  async insertIdempotency(row: IdempotencyRow) {
    await this.orm().insert(automationIdempotency).values(row)
  }

  private enrollment(row: typeof automationEnrollments.$inferSelect): EnrollmentRow {
    return {
      ...row,
      state: row.state as EnrollmentRow['state'],
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
      endedAt: isoOrNull(row.endedAt),
    }
  }
  private run(row: typeof automationRuns.$inferSelect): RunRow {
    return {
      ...row,
      status: row.status as RunRow['status'],
      resumeAt: isoOrNull(row.resumeAt),
      startedAt: iso(row.startedAt),
      finishedAt: isoOrNull(row.finishedAt),
    }
  }
  private outboxRow(row: typeof automationOutbox.$inferSelect): OutboxRow {
    return {
      ...row,
      kind: row.kind as OutboxRow['kind'],
      status: row.status as OutboxRow['status'],
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    }
  }
  private async total(table: AnyPgTable, where: SQL | undefined): Promise<number> {
    const rows = await this.orm().select({ total: count() }).from(table).where(where)
    return Number(rows[0]?.total ?? 0)
  }
}
