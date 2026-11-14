import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { and, asc, count, desc, eq, inArray, lte, notInArray, or, sql, type SQL } from 'drizzle-orm'
import type { AnyPgTable } from 'drizzle-orm/pg-core'
import {
  commitWork,
  emptyWorkState,
  WorkEngine,
  type Attribution,
  type FormField,
  type FormLayoutItem,
  type WorkGateway,
  type WorkflowDefinition,
} from '@aera/domain'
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
  automationWebhookSecrets,
  automationWorkflows,
  type OutboxAttempt,
} from './automation-schema'
import type { AeraDatabase } from './store'
import { drizzleWork } from './work-store'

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
  status: 'waiting' | 'succeeded' | 'failed' | 'cancelled'
  failureReason: string | null
  origin: string
  confirm: boolean
  correlationId: string | null
  resumeAt: string | null
  /** Unattended resumes that threw; bounded by the scheduler before the run fails. */
  resumeAttempts: number
  lastResumeError: string | null
  /** Snapshot of the workflow at start; null for runs recorded before snapshots existed. */
  definition: WorkflowDefinition | null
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
  status: 'queued' | 'succeeded' | 'failed' | 'waiting' | 'outbox_pending' | 'skipped'
  failureReason: string | null
  retryCount: number
  branchId: string | null
  /** What the step produced, e.g. `task:<work task id>` or `outbox:<id>`. */
  outputRef: string | null
  startedAt: string | null
  finishedAt: string | null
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
export type RunFilter = {
  workflowId?: string
  status?: RunRow['status']
  origin?: string
  subjectId?: string
}
export type OutboxFilter = {
  status?: OutboxRow['status']
  kind?: OutboxRow['kind']
  runId?: string
}
/** Display data for a run subject; `null` fields stay unknown, never invented. */
export type LeadLabel = { name: string | null; email: string | null; deleted: boolean }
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
  /** Runs `fn` under the workspace lock only if nobody holds it; never waits. */
  tryLock<T>(
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }>
  /** Workspaces with a due waiting run of an enabled workflow and enabled automation. */
  listDueWorkspaces(now: string, limit: number, exclude: readonly string[]): Promise<string[]>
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
  listRuns(workspaceId: string, filter: RunFilter, query: PageQuery): Promise<Page<RunRow>>
  /** Names of the given workflows in one read; missing ids are absent from the map. */
  workflowNames(workspaceId: string, ids: readonly string[]): Promise<Map<string, string>>
  /** Labels of the given leads in one read; missing ids are absent from the map. */
  leadLabels(workspaceId: string, ids: readonly string[]): Promise<Map<string, LeadLabel>>
  listDueRuns(workspaceId: string, now: string, limit: number): Promise<RunRow[]>
  listWaitingRuns(
    workspaceId: string,
    filter: { workflowId?: string; enrollmentId?: string },
  ): Promise<RunRow[]>
  insertStep(row: StepRow): Promise<void>
  updateStep(row: StepRow): Promise<void>
  listSteps(runId: string): Promise<StepRow[]>
  /** The canonical task authority, bound to the current lock transaction when there is one. */
  work(workspaceId: string): Promise<WorkGateway>
  insertOutbox(row: OutboxRow): Promise<void>
  updateOutbox(row: OutboxRow): Promise<void>
  getOutbox(workspaceId: string, id: string): Promise<OutboxRow | null>
  listOutbox(workspaceId: string, query: PageQuery, filter?: OutboxFilter): Promise<Page<OutboxRow>>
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

export type MemoryAutomationOptions = {
  /** Shares tasks with the tenant store so /work/tasks sees what workflows created. */
  work?: (workspaceId: string) => Promise<WorkGateway>
}

function memoryWorkGateway(): WorkGateway {
  let state = emptyWorkState()
  const ctx = () => ({ now: new Date().toISOString(), id: () => `wrk_${randomUUID()}` })
  let tail: Promise<unknown> = Promise.resolve()
  return {
    read: async (fn) => fn(new WorkEngine(state, ctx())),
    commit: (idempotency, fn) => {
      const run = tail.then(() =>
        commitWork(
          async () => state,
          async (next) => {
            state = next
          },
          ctx(),
          idempotency,
          fn,
        ),
      )
      tail = run.catch(() => undefined)
      return run
    },
  }
}

export class MemoryAutomationRepository implements AutomationRepository {
  constructor(private readonly options: MemoryAutomationOptions = {}) {}

  private readonly tails = new Map<string, Promise<unknown>>()
  private readonly held = new Map<string, number>()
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
  private readonly workGateways = new Map<string, WorkGateway>()
  private readonly outbox: OutboxRow[] = []
  private readonly idempotency: IdempotencyRow[] = []

  async lock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    this.held.set(workspaceId, (this.held.get(workspaceId) ?? 0) + 1)
    const previous = this.tails.get(workspaceId) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    this.tails.set(workspaceId, settled)
    void settled.then(() => {
      const left = (this.held.get(workspaceId) ?? 1) - 1
      if (left > 0) this.held.set(workspaceId, left)
      else this.held.delete(workspaceId)
    })
    return run
  }
  async tryLock<T>(workspaceId: string, fn: () => Promise<T>) {
    if (this.held.has(workspaceId)) return { acquired: false as const }
    return { acquired: true as const, value: await this.lock(workspaceId, fn) }
  }
  async listDueWorkspaces(now: string, limit: number, exclude: readonly string[]) {
    const first = new Map<string, string>()
    for (const run of this.runs) {
      if (run.status !== 'waiting' || exclude.includes(run.workspaceId)) continue
      if (run.resumeAt !== null && run.resumeAt > now) continue
      if (!this.settings.get(run.workspaceId)?.enabled) continue
      const workflow = this.workflows.find((item) => item.id === run.workflowId)
      if (!workflow?.enabled) continue
      const at = run.resumeAt ?? ''
      const seen = first.get(run.workspaceId)
      if (seen === undefined || at < seen) first.set(run.workspaceId, at)
    }
    return [...first.entries()]
      .sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([workspaceId]) => workspaceId)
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
  async listRuns(workspaceId: string, filter: RunFilter, query: PageQuery) {
    const rows = orderBy(
      this.runs.filter(
        (item) =>
          item.workspaceId === workspaceId &&
          (filter.workflowId === undefined || item.workflowId === filter.workflowId) &&
          (filter.status === undefined || item.status === filter.status) &&
          (filter.origin === undefined || item.origin === filter.origin) &&
          (filter.subjectId === undefined || item.subjectId === filter.subjectId),
      ),
      query.direction,
      (item) => item.startedAt,
      (item) => item.id,
    )
    return pageOf(rows, query)
  }
  async listWaitingRuns(
    workspaceId: string,
    filter: { workflowId?: string; enrollmentId?: string },
  ) {
    return this.runs.filter(
      (item) =>
        item.workspaceId === workspaceId &&
        item.status === 'waiting' &&
        (filter.workflowId === undefined || item.workflowId === filter.workflowId) &&
        (filter.enrollmentId === undefined || item.enrollmentId === filter.enrollmentId),
    )
  }
  async listDueRuns(workspaceId: string, now: string, limit: number) {
    return orderBy(
      this.runs.filter(
        (item) =>
          item.workspaceId === workspaceId &&
          item.status === 'waiting' &&
          (item.resumeAt === null || item.resumeAt <= now) &&
          this.workflows.some((workflow) => workflow.id === item.workflowId && workflow.enabled),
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
  async work(workspaceId: string) {
    if (this.options.work) return this.options.work(workspaceId)
    let gateway = this.workGateways.get(workspaceId)
    if (!gateway) {
      gateway = memoryWorkGateway()
      this.workGateways.set(workspaceId, gateway)
    }
    return gateway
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
  async workflowNames(workspaceId: string, ids: readonly string[]) {
    return new Map(
      this.workflows
        .filter((item) => item.workspaceId === workspaceId && ids.includes(item.id))
        .map((item) => [item.id, item.name]),
    )
  }
  async leadLabels(workspaceId: string, ids: readonly string[]) {
    return new Map(
      this.leads
        .filter((item) => item.workspaceId === workspaceId && ids.includes(item.id))
        .map((item) => [
          item.id,
          { name: item.name, email: item.email, deleted: item.deletedAt !== null },
        ]),
    )
  }
  async listOutbox(workspaceId: string, query: PageQuery, filter: OutboxFilter = {}) {
    const rows = orderBy(
      this.outbox.filter(
        (item) =>
          item.workspaceId === workspaceId &&
          (filter.status === undefined || item.status === filter.status) &&
          (filter.kind === undefined || item.kind === filter.kind) &&
          (filter.runId === undefined || item.runId === filter.runId),
      ),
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

/**
 * Keeps lock waiters off the connection pool. A locked section holds one pooled connection for its
 * transaction and its body reads and writes deals through the CRM store, which takes a second one.
 * Without this gate, events for one workspace each grab a connection just to wait on the advisory
 * lock, and the holder can then never get the second connection it needs: the API stops. Here a
 * waiter queues in memory per workspace, and at most `limit` sections hold a connection at once,
 * which leaves the rest of the pool to their bodies and to ordinary requests.
 */
export class AutomationLockGate {
  private readonly tails = new Map<string, Promise<void>>()
  private readonly waiting: Array<() => void> = []
  private active = 0

  constructor(private readonly limit = 4) {}

  /** True while a section of this workspace runs or waits in this process. */
  busy(workspaceId: string) {
    return this.tails.has(workspaceId)
  }

  async run<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(workspaceId) ?? Promise.resolve()
    let release!: () => void
    const mine = new Promise<void>((resolve) => (release = resolve))
    const tail = previous.then(() => mine)
    this.tails.set(workspaceId, tail)
    try {
      await previous
      await this.acquire()
      try {
        return await fn()
      } finally {
        this.active -= 1
        this.waiting.shift()?.()
      }
    } finally {
      release()
      if (this.tails.get(workspaceId) === tail) this.tails.delete(workspaceId)
    }
  }

  private acquire() {
    if (this.active < this.limit) {
      this.active += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve) =>
      this.waiting.push(() => {
        this.active += 1
        resolve()
      }),
    )
  }
}

export class DrizzleAutomationRepository implements AutomationRepository {
  private readonly tx = new AsyncLocalStorage<AeraDatabase>()
  private readonly held = new AsyncLocalStorage<string>()

  constructor(
    private readonly db: AeraDatabase,
    private readonly gate = new AutomationLockGate(),
  ) {}

  private orm() {
    return this.tx.getStore() ?? this.db
  }

  async lock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    // Already inside a locked section of this call chain: the advisory lock is held, reuse it.
    if (this.held.getStore() === workspaceId) return fn()
    return this.gate.run(workspaceId, () =>
      this.db.transaction(async (transaction) => {
        await transaction.execute(sql`select pg_advisory_xact_lock(hashtext(${workspaceId}))`)
        return this.held.run(workspaceId, () =>
          this.tx.run(transaction as unknown as AeraDatabase, fn),
        )
      }),
    )
  }
  async tryLock<T>(workspaceId: string, fn: () => Promise<T>) {
    if (this.gate.busy(workspaceId)) return { acquired: false as const }
    return this.gate.run(workspaceId, () => this.tryLockOnce(workspaceId, fn))
  }
  private async tryLockOnce<T>(workspaceId: string, fn: () => Promise<T>) {
    return this.db.transaction(async (transaction) => {
      const result = await transaction.execute(
        sql`select pg_try_advisory_xact_lock(hashtext(${workspaceId})) as locked`,
      )
      const rows = (
        Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])
      ) as Array<{ locked: boolean }>
      if (rows[0]?.locked !== true) return { acquired: false as const }
      return {
        acquired: true as const,
        value: await this.held.run(workspaceId, () =>
          this.tx.run(transaction as unknown as AeraDatabase, fn),
        ),
      }
    })
  }
  async listDueWorkspaces(now: string, limit: number, exclude: readonly string[]) {
    const rows = await this.orm()
      .select({ workspaceId: automationRuns.workspaceId })
      .from(automationRuns)
      .innerJoin(
        automationWorkflows,
        and(
          eq(automationWorkflows.id, automationRuns.workflowId),
          eq(automationWorkflows.enabled, true),
        ),
      )
      .innerJoin(
        automationSettings,
        and(
          eq(automationSettings.workspaceId, automationRuns.workspaceId),
          eq(automationSettings.enabled, true),
        ),
      )
      .where(
        and(
          eq(automationRuns.status, 'waiting'),
          or(lte(automationRuns.resumeAt, now), sql`${automationRuns.resumeAt} is null`),
          exclude.length > 0 ? notInArray(automationRuns.workspaceId, [...exclude]) : undefined,
        ),
      )
      .groupBy(automationRuns.workspaceId)
      .orderBy(
        sql`min(${automationRuns.resumeAt}) asc nulls first`,
        asc(automationRuns.workspaceId),
      )
      .limit(limit)
    return rows.map((row) => row.workspaceId)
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
  async listRuns(workspaceId: string, filter: RunFilter, query: PageQuery) {
    const filters = [eq(automationRuns.workspaceId, workspaceId)]
    if (filter.workflowId) filters.push(eq(automationRuns.workflowId, filter.workflowId))
    if (filter.status) filters.push(eq(automationRuns.status, filter.status))
    if (filter.origin) filters.push(eq(automationRuns.origin, filter.origin))
    if (filter.subjectId) filters.push(eq(automationRuns.subjectId, filter.subjectId))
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
  async listWaitingRuns(
    workspaceId: string,
    filter: { workflowId?: string; enrollmentId?: string },
  ) {
    const filters = [
      eq(automationRuns.workspaceId, workspaceId),
      eq(automationRuns.status, 'waiting'),
    ]
    if (filter.workflowId !== undefined)
      filters.push(eq(automationRuns.workflowId, filter.workflowId))
    if (filter.enrollmentId !== undefined)
      filters.push(eq(automationRuns.enrollmentId, filter.enrollmentId))
    const rows = await this.orm()
      .select()
      .from(automationRuns)
      .where(and(...filters))
    return rows.map((row) => this.run(row))
  }
  async listDueRuns(workspaceId: string, now: string, limit: number) {
    const rows = await this.orm()
      .select()
      .from(automationRuns)
      .innerJoin(
        automationWorkflows,
        and(
          eq(automationWorkflows.id, automationRuns.workflowId),
          eq(automationWorkflows.enabled, true),
        ),
      )
      .where(
        and(
          eq(automationRuns.workspaceId, workspaceId),
          eq(automationRuns.status, 'waiting'),
          or(lte(automationRuns.resumeAt, now), sql`${automationRuns.resumeAt} is null`),
        ),
      )
      .orderBy(asc(automationRuns.resumeAt), asc(automationRuns.id))
      .limit(limit)
    return rows.map((row) => this.run(row.automation_runs))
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
  async work(workspaceId: string) {
    return drizzleWork(this.orm() as unknown as Parameters<typeof drizzleWork>[0], workspaceId)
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
  async workflowNames(workspaceId: string, ids: readonly string[]) {
    if (ids.length === 0) return new Map<string, string>()
    const rows = await this.orm()
      .select({ id: automationWorkflows.id, name: automationWorkflows.name })
      .from(automationWorkflows)
      .where(
        and(
          eq(automationWorkflows.workspaceId, workspaceId),
          inArray(automationWorkflows.id, [...ids]),
        ),
      )
    return new Map(rows.map((row) => [row.id, row.name]))
  }
  async leadLabels(workspaceId: string, ids: readonly string[]) {
    if (ids.length === 0) return new Map<string, LeadLabel>()
    const rows = await this.orm()
      .select({
        id: automationLeads.id,
        name: automationLeads.name,
        email: automationLeads.email,
        deletedAt: automationLeads.deletedAt,
      })
      .from(automationLeads)
      .where(
        and(eq(automationLeads.workspaceId, workspaceId), inArray(automationLeads.id, [...ids])),
      )
    return new Map(
      rows.map((row) => [
        row.id,
        { name: row.name, email: row.email, deleted: row.deletedAt !== null },
      ]),
    )
  }
  async listOutbox(workspaceId: string, query: PageQuery, filter: OutboxFilter = {}) {
    const filters = [eq(automationOutbox.workspaceId, workspaceId)]
    if (filter.status) filters.push(eq(automationOutbox.status, filter.status))
    if (filter.kind) filters.push(eq(automationOutbox.kind, filter.kind))
    if (filter.runId) filters.push(eq(automationOutbox.runId, filter.runId))
    const where = and(...filters)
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
