import { createHash, createHmac } from 'node:crypto'
import type {
  AuditAction,
  Attribution,
  AutomationOrigin,
  FormField,
  AutomationTrigger,
  Subject,
  WorkflowAction,
  WorkflowDefinition,
  WorkflowProvenance,
} from '@aera/domain'
import {
  INGESTED_LEAD_SOURCES,
  WORKFLOW_LINK_TYPES,
  WorkError,
  LEAD_SOURCE_TYPES,
  LEAD_STATUSES,
  delayResumeAt,
  EMAIL_TRANSPORT_NOT_CONFIGURED,
  MESSAGE_CHANNEL_UNAVAILABLE,
  automationSchema,
  emailBlocker,
  findAction,
  isDestructive,
  leadDedupKey,
  parseAttribution,
  parseFormDefinition,
  parseWorkflowDefinition,
  planWorkflow,
  unpersistedReason,
  validateSubmission,
} from '@aera/domain'
import type {
  AutomationRepository,
  Direction,
  EnrollmentRow,
  FormRow,
  LeadRow,
  LeadStatus,
  OutboxFilter,
  OutboxRow,
  PageQuery,
  RuleRow,
  RunFilter,
  RunRow,
  StepRow,
  WorkflowRow,
} from './automation-repository'

export type AutomationAudit = {
  action: AuditAction
  targetType: string
  targetId: string
  details: Record<string, string | number | boolean | null>
}

export type CommandResult<T> = {
  workspaceId: string
  status: number
  body: T
  audits: AutomationAudit[]
  replayed: boolean
}

export class AutomationError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 422
  readonly fields?: Record<string, string>
  readonly audits: AutomationAudit[]
  readonly workspaceId?: string

  constructor(
    status: AutomationError['status'],
    code: string,
    options?: { fields?: Record<string, string>; audits?: AutomationAudit[]; workspaceId?: string },
  ) {
    super(code)
    this.status = status
    this.audits = options?.audits ?? []
    if (options?.fields) this.fields = options.fields
    if (options?.workspaceId) this.workspaceId = options.workspaceId
  }
}

export type WebhookTransport = (input: {
  url: string
  body: string
  headers: Record<string, string>
}) => Promise<{ status: number }>

type Page = PageQuery & { sort?: string; status?: string; sourceType?: string }

const PAGE: PageQuery = { limit: 50, offset: 0, direction: 'desc' }

/** Actor recorded on Work tasks and audit rows that a workflow run created or completed. */
export const AUTOMATION_ACTOR = 'system:automation'
/** Marks tasks copied from the retired automation_tasks table by migration 0044. */
export const LEGACY_TASK_LINK = 'legacy_automation_task'

export const RESUME_MAX_ATTEMPTS = 5
export const RESUME_BACKOFF_MS = 60_000
export const RUN_RETRY_LIMIT = 5
/**
 * Retrying these steps needs an explicit `confirm`: a destructive action, or an email the
 * provider may already have accepted before the delivery was interrupted.
 */
const CONFIRM_RETRY_REASONS = new Set(['CONFIRM_REQUIRED', 'AUTOMATION_EMAIL_DELIVERY_UNCERTAIN'])

export type UnattendedResume = {
  workspaceId: string
  /** Another replica holds the workspace; nothing was touched. */
  busy: boolean
  resumed: Array<Record<string, unknown>>
  failed: Array<{
    runId: string
    status: string
    attempts: number
    error: string
    nextResumeAt: string | null
  }>
  refused: string[]
  audits: AutomationAudit[]
}

/** A deal as a workflow sees it: fields for conditions plus what the actions need. */
export type DealAutomationSnapshot = {
  subject: Subject
  ownerId: string | null
  contactEmail: string | null
}

/**
 * The CRM's own deals, reached from workflows. `patch` applies a change as the automation actor;
 * it answers `invalid` for a change the deal refuses (unknown stage, inactive owner, bad value).
 */
export type DealAutomationPort = {
  read(workspaceId: string, dealId: string): Promise<DealAutomationSnapshot | null>
  patch(
    workspaceId: string,
    dealId: string,
    patch: Record<string, unknown>,
  ): Promise<'ok' | 'not_found' | 'invalid'>
}

/** Deal events a workflow can start on. */
export type DealAutomationEvent = {
  dealId: string
  /** Every trigger this change fires: a new deal is `record_created`, a move also `stage_changed`. */
  triggers: AutomationTrigger[]
  stageId: string | null
  correlationId?: string
}

export type AutomationServiceOptions = {
  /** Task owners must be active members; anyone else leaves the task unassigned. */
  isActiveMember?: (workspaceId: string, userId: string) => Promise<boolean>
  /** Deal workflows (created, changed, stage changed) run only when Core wires its deals in. */
  deals?: DealAutomationPort
  /** An email transport delivers the automation outbox. Without it `send_email` fails honestly. */
  emailDelivery?: boolean
}

function emailSubject(payload: string): string | null {
  try {
    const value: unknown = JSON.parse(payload)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const subject = (value as Record<string, unknown>)['subject']
    return typeof subject === 'string' ? subject : null
  } catch {
    return null
  }
}

/** Automatic re-sends of a webhook after a transient failure: 1 min, 5 min, 30 min. */
const WEBHOOK_RETRY_BACKOFF_SECONDS = [60, 300, 1800] as const

/** Network errors, rate limits and server errors may pass on a later try; the rest will not. */
function transientWebhookError(code: string): boolean {
  return code === 'TRANSPORT_FAILED' || code === 'HTTP_429' || /^HTTP_5\d\d$/.test(code)
}

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

function audit(
  action: AuditAction,
  targetType: string,
  targetId: string,
  details: Record<string, string | number | boolean | null>,
): AutomationAudit {
  return { action, targetType, targetId, details }
}

function actionsOf(definition: WorkflowDefinition): WorkflowAction[] {
  return [...definition.branches.flatMap((branch) => branch.actions), ...definition.elseActions]
}

function subjectOf(lead: LeadRow): Subject {
  return {
    status: lead.status,
    sourceType: lead.sourceType,
    sourceName: lead.sourceName,
    email: lead.email,
    phone: lead.phone,
    name: lead.name,
    stage: lead.stage,
    tags: lead.tags,
    assigneeId: lead.assigneeId,
    ...lead.fields,
  }
}

function contactOf(fields: FormField[], values: Record<string, string>) {
  const email = fields.find((field) => field.type === 'email')
  const phone = fields.find((field) => field.type === 'phone')
  const name = fields.find((field) => field.key === 'name' || field.key === 'full_name')
  return {
    email: email ? (values[email.key] ?? null) : null,
    phone: phone ? (values[phone.key] ?? null) : null,
    name: name ? (values[name.key] ?? null) : null,
  }
}

function publicForm(form: FormRow) {
  return {
    name: form.name,
    consentRequired: true,
    fields: form.fields.map((field) => ({
      key: field.key,
      label: field.label,
      type: field.type,
      required: field.required,
      ...(field.options ? { options: field.options } : {}),
    })),
    layout: form.layout,
  }
}

function leadDto(lead: LeadRow) {
  return {
    id: lead.id,
    sourceType: lead.sourceType,
    sourceName: lead.sourceName,
    status: lead.status,
    assigneeId: lead.assigneeId,
    email: lead.email,
    phone: lead.phone,
    name: lead.name,
    attribution: lead.attribution,
    fields: lead.fields,
    tags: lead.tags,
    stage: lead.stage,
    submissionId: lead.submissionId,
    routingRuleId: lead.routingRuleId,
    deletedAt: lead.deletedAt,
    createdAt: lead.createdAt,
    updatedAt: lead.updatedAt,
  }
}

function workflowDto(workflow: WorkflowRow, secretIds: string[]) {
  return {
    id: workflow.id,
    name: workflow.name,
    enabled: workflow.enabled,
    definition: workflow.definition,
    webhookActions: secretIds,
    createdAt: workflow.createdAt,
    updatedAt: workflow.updatedAt,
  }
}

export class AutomationService {
  constructor(
    private readonly repo: AutomationRepository,
    private readonly now: () => Date,
    private readonly ids: () => string,
    private readonly secrets: () => string,
    private readonly webhook?: WebhookTransport,
    private readonly options: AutomationServiceOptions = {},
  ) {}

  private delivery() {
    return { email: this.options.emailDelivery === true }
  }

  private at() {
    return this.now().toISOString()
  }

  /** Reads the stored flag. Missing stays missing so preview and lists do not insert a row. */
  private async enabled(workspaceId: string, materialize = false) {
    let settings = await this.repo.readSettings(workspaceId)
    if (!settings && materialize) {
      const at = this.at()
      await this.repo.writeSettings({ workspaceId, enabled: true, updatedAt: at })
      settings = { workspaceId, enabled: true, updatedAt: at }
    }
    if (!settings?.enabled)
      throw new AutomationError(403, 'AUTOMATION_NOT_ENTITLED', { workspaceId })
  }

  private async remembered<T>(
    workspaceId: string,
    scope: string,
    key: string | null,
    requestHash: string | null,
    produce: () => Promise<CommandResult<T>>,
  ): Promise<CommandResult<T>> {
    if (!key || !requestHash) return produce()
    const existing = await this.repo.readIdempotency(workspaceId, scope, key)
    if (existing) {
      if (existing.requestHash !== requestHash)
        throw new AutomationError(409, 'IDEMPOTENCY_CONFLICT', { workspaceId })
      return {
        workspaceId,
        status: existing.statusCode,
        body: existing.response as T,
        audits: [],
        replayed: true,
      }
    }
    const result = await produce()
    if (result.status < 400) {
      await this.repo.insertIdempotency({
        workspaceId,
        scope,
        key,
        requestHash,
        statusCode: result.status,
        response: result.body as Record<string, unknown>,
        createdAt: this.at(),
      })
    }
    return result
  }

  async getSettings(workspaceId: string): Promise<CommandResult<{ automationEnabled: boolean }>> {
    return this.repo.lock(workspaceId, async () => {
      const current = await this.repo.readSettings(workspaceId)
      if (current) {
        return {
          workspaceId,
          status: 200,
          body: { automationEnabled: current.enabled },
          audits: [],
          replayed: false,
        }
      }
      const at = this.at()
      await this.repo.writeSettings({ workspaceId, enabled: true, updatedAt: at })
      return {
        workspaceId,
        status: 200,
        body: { automationEnabled: true },
        audits: [
          audit('automation_settings_changed', 'automation_settings', workspaceId, {
            enabled: true,
            materialized: true,
          }),
        ],
        replayed: false,
      }
    })
  }

  async setSettings(
    workspaceId: string,
    enabled: boolean,
  ): Promise<CommandResult<{ automationEnabled: boolean }>> {
    return this.repo.lock(workspaceId, async () => {
      const at = this.at()
      await this.repo.writeSettings({ workspaceId, enabled, updatedAt: at })
      return {
        workspaceId,
        status: 200,
        body: { automationEnabled: enabled },
        audits: [
          audit('automation_settings_changed', 'automation_settings', workspaceId, {
            enabled,
            materialized: false,
          }),
        ],
        replayed: false,
      }
    })
  }

  async saveWorkflow(
    workspaceId: string,
    input: { id?: string; name: string; enabled: boolean; definition: unknown },
    idempotency: { key: string | null; hash: string | null },
  ) {
    const parsed = parseWorkflowDefinition(input.definition)
    if (!parsed.ok) throw new AutomationError(400, 'VALIDATION_FAILED', { fields: parsed.fields })
    const name = input.name.trim()
    if (name.length === 0 || name.length > 120)
      throw new AutomationError(400, 'VALIDATION_FAILED', { fields: { name: 'REQUIRED' } })
    return this.repo.lock(workspaceId, () =>
      this.remembered(workspaceId, 'workflow.save', idempotency.key, idempotency.hash, async () => {
        await this.enabled(workspaceId, true)
        const at = this.at()
        const existing = input.id ? await this.repo.getWorkflow(workspaceId, input.id) : null
        if (input.id && !existing)
          throw new AutomationError(404, 'WORKFLOW_NOT_FOUND', { workspaceId })
        const row: WorkflowRow = {
          id: existing?.id ?? this.ids(),
          workspaceId,
          name,
          enabled: input.enabled,
          definition: parsed.value,
          createdAt: existing?.createdAt ?? at,
          updatedAt: at,
        }
        if (existing) await this.repo.updateWorkflow(row)
        else await this.repo.insertWorkflow(row)
        await this.syncSecrets(workspaceId, row)
        const secrets = (await this.repo.listSecrets(row.id)).map((item) => item.actionId)
        return {
          workspaceId,
          status: existing ? 200 : 201,
          body: workflowDto(row, secrets),
          audits: [
            audit('workflow_saved', 'workflow', row.id, { enabled: row.enabled, name: row.name }),
          ],
          replayed: false,
        }
      }),
    )
  }

  private async syncSecrets(workspaceId: string, workflow: WorkflowRow) {
    const wanted = actionsOf(workflow.definition)
      .filter((action) => action.type === 'webhook')
      .map((action) => action.id)
    const existing = await this.repo.listSecrets(workflow.id)
    for (const actionId of wanted) {
      if (!existing.some((item) => item.actionId === actionId))
        await this.repo.upsertSecret(workspaceId, workflow.id, actionId, this.secrets())
    }
    for (const item of existing) {
      if (!wanted.includes(item.actionId)) await this.repo.deleteSecret(workflow.id, item.actionId)
    }
  }

  async setWorkflowEnabled(workspaceId: string, workflowId: string, enabled: boolean) {
    return this.repo.lock(workspaceId, async () => {
      await this.enabled(workspaceId, true)
      const workflow = await this.repo.getWorkflow(workspaceId, workflowId)
      if (!workflow) throw new AutomationError(404, 'WORKFLOW_NOT_FOUND', { workspaceId })
      const updated = { ...workflow, enabled, updatedAt: this.at() }
      await this.repo.updateWorkflow(updated)
      // Waiting runs of a switched-off workflow end now, with the reason in their history,
      // instead of sitting in the queue or resuming if the workflow is switched on again.
      const cancelled = enabled
        ? []
        : await this.cancelWaiting(workspaceId, { workflowId }, 'WORKFLOW_DISABLED')
      const secrets = (await this.repo.listSecrets(workflow.id)).map((item) => item.actionId)
      return {
        workspaceId,
        status: 200,
        body: workflowDto(updated, secrets),
        audits: [
          audit('workflow_toggled', 'workflow', workflow.id, { enabled }),
          ...cancelled.map((run) =>
            audit('run_recorded', 'run', run.id, {
              status: 'cancelled',
              failureReason: 'WORKFLOW_DISABLED',
            }),
          ),
        ],
        replayed: false,
      }
    })
  }

  async listWorkflows(workspaceId: string, query: PageQuery & { sort: 'createdAt' | 'name' }) {
    await this.enabled(workspaceId)
    const page = await this.repo.listWorkflows(workspaceId, query)
    const items = await Promise.all(
      page.items.map(async (workflow) =>
        workflowDto(
          workflow,
          (await this.repo.listSecrets(workflow.id)).map((item) => item.actionId),
        ),
      ),
    )
    return { workspaceId, status: 200, body: { ...page, items }, audits: [], replayed: false }
  }

  /** Editor contract: fields, confirmation, support and requirements of every action. */
  actionSchema() {
    return automationSchema(this.delivery())
  }

  async preview(workspaceId: string, workflowId: string, subject: Subject, confirm: boolean) {
    await this.enabled(workspaceId)
    const workflow = await this.repo.getWorkflow(workspaceId, workflowId)
    if (!workflow) throw new AutomationError(404, 'WORKFLOW_NOT_FOUND', { workspaceId })
    const plan = planWorkflow(workflow.definition, subject, this.now(), confirm, this.delivery())
    return {
      workspaceId,
      status: 200,
      body: { workflowId, enabled: workflow.enabled, dryRun: true, sideEffects: 'none', ...plan },
      audits: [],
      replayed: false,
    }
  }

  async enroll(
    workspaceId: string,
    input: {
      workflowId: string
      subjectType: 'lead'
      subjectId: string
      origin: AutomationOrigin
      confirm: boolean
      correlationId?: string
      actorId: string
    },
    idempotency: { key: string | null; hash: string | null } = { key: null, hash: null },
  ) {
    return this.repo.lock(workspaceId, () =>
      this.remembered(
        workspaceId,
        'workflow.enroll',
        idempotency.key,
        idempotency.hash,
        async () => {
          await this.resumeDueLocked(workspaceId)
          return this.enrollLocked(workspaceId, input)
        },
      ),
    )
  }

  private async enrollLocked(
    workspaceId: string,
    input: {
      workflowId: string
      subjectType: 'lead'
      subjectId: string
      origin: AutomationOrigin
      confirm: boolean
      correlationId?: string
      actorId: string
    },
  ): Promise<CommandResult<Record<string, unknown>>> {
    await this.enabled(workspaceId, true)
    if (input.origin === 'ai') {
      throw new AutomationError(403, 'UNATTENDED_ORIGIN_REFUSED', {
        workspaceId,
        audits: [
          audit('automation_origin_refused', 'workflow', input.workflowId, {
            origin: 'ai',
            subjectId: input.subjectId,
          }),
        ],
      })
    }
    const workflow = await this.repo.getWorkflow(workspaceId, input.workflowId)
    if (!workflow) throw new AutomationError(404, 'WORKFLOW_NOT_FOUND', { workspaceId })
    if (!workflow.enabled) throw new AutomationError(409, 'WORKFLOW_DISABLED', { workspaceId })
    const lead = await this.repo.getLead(workspaceId, input.subjectId)
    if (!lead || lead.deletedAt) throw new AutomationError(404, 'LEAD_NOT_FOUND', { workspaceId })
    const active = await this.repo.getActiveEnrollment(workspaceId, workflow.id, 'lead', lead.id)
    if (active) {
      return {
        workspaceId,
        status: 200,
        body: { enrollment: active, run: null, alreadyEnrolled: true },
        audits: [],
        replayed: false,
      }
    }
    const at = this.at()
    const enrollment: EnrollmentRow = {
      id: this.ids(),
      workspaceId,
      workflowId: workflow.id,
      subjectType: 'lead',
      subjectId: lead.id,
      state: 'enrolled',
      origin: input.origin,
      createdAt: at,
      updatedAt: at,
      endedAt: null,
    }
    const inserted = await this.repo.insertEnrollment(enrollment)
    if (inserted === 'duplicate') {
      const winner = await this.repo.getActiveEnrollment(workspaceId, workflow.id, 'lead', lead.id)
      return {
        workspaceId,
        status: 200,
        body: { enrollment: winner, run: null, alreadyEnrolled: true },
        audits: [],
        replayed: false,
      }
    }
    await this.repo.insertEnrollmentEvent({
      id: this.ids(),
      workspaceId,
      enrollmentId: enrollment.id,
      kind: 'enrolled',
      actorId: input.actorId,
      reason: null,
      at,
    })
    const run = await this.startRun(workspaceId, workflow, enrollment, subjectOf(lead), input, at)
    return {
      workspaceId,
      status: 201,
      body: { enrollment, run, alreadyEnrolled: false },
      audits: [
        audit('enrollment_recorded', 'enrollment', enrollment.id, {
          workflowId: workflow.id,
          subjectId: lead.id,
          origin: input.origin,
        }),
        audit('run_recorded', 'run', run.id, {
          status: run.status,
          failureReason: run.failureReason,
        }),
      ],
      replayed: false,
    }
  }

  private async startRun(
    workspaceId: string,
    workflow: WorkflowRow,
    enrollment: EnrollmentRow,
    subject: Subject,
    input: { origin: AutomationOrigin; confirm: boolean; correlationId?: string },
    at: string,
  ) {
    const plan = planWorkflow(
      workflow.definition,
      subject,
      new Date(at),
      input.confirm,
      this.delivery(),
    )
    const run: RunRow = {
      id: this.ids(),
      workspaceId,
      workflowId: workflow.id,
      enrollmentId: enrollment.id,
      subjectType: enrollment.subjectType,
      subjectId: enrollment.subjectId,
      status: 'waiting',
      failureReason: plan.matched ? null : 'CONDITIONS_NOT_MET',
      origin: input.origin,
      confirm: input.confirm,
      correlationId: input.correlationId ?? null,
      resumeAt: plan.outsideWindow ? plan.resumeAt : null,
      resumeAttempts: 0,
      lastResumeError: null,
      definition: workflow.definition,
      startedAt: at,
      finishedAt: null,
    }
    await this.repo.insertRun(run)
    for (const step of plan.steps) {
      const row: StepRow = {
        id: this.ids(),
        workspaceId,
        runId: run.id,
        position: step.position,
        actionId: step.actionId,
        actionType: step.type,
        status: 'queued',
        failureReason: null,
        retryCount: 0,
        branchId: step.branchId,
        outputRef: null,
        startedAt: null,
        finishedAt: null,
      }
      await this.repo.insertStep(row)
    }
    if (!plan.matched || plan.outsideWindow) {
      const finished: RunRow = plan.matched
        ? run
        : { ...run, status: 'succeeded', finishedAt: at, resumeAt: null }
      if (!plan.matched) await this.repo.updateRun(finished)
      return this.runDto(finished)
    }
    return this.runDto(await this.execute(run, workflow.definition, at))
  }

  private async execute(run: RunRow, definition: WorkflowDefinition, at: string): Promise<RunRow> {
    const steps = await this.repo.listSteps(run.id)
    let current = run
    for (const step of steps) {
      if (step.status === 'succeeded' || step.status === 'outbox_pending') continue
      if (step.status === 'waiting') {
        if (step.actionType === 'delay' && (current.resumeAt === null || current.resumeAt <= at)) {
          await this.repo.updateStep({ ...step, status: 'succeeded', finishedAt: at })
          continue
        }
        return current
      }
      if (step.status === 'failed') return current
      const action = findAction(definition, step.actionId)
      const outcome = await this.apply(current, step, action, definition, at)
      current = outcome.run
      if (outcome.stop) return current
    }
    const finished: RunRow = { ...current, status: 'succeeded', resumeAt: null, finishedAt: at }
    await this.repo.updateRun(finished)
    return finished
  }

  private async apply(
    run: RunRow,
    step: StepRow,
    action: WorkflowAction | null,
    definition: WorkflowDefinition,
    at: string,
  ): Promise<{ run: RunRow; stop: boolean }> {
    const started = { ...step, startedAt: at }
    if (!action) return this.fail(run, started, 'ACTION_NOT_FOUND', at)
    const unsupported = unpersistedReason(action, run.subjectType === 'deal' ? 'deal' : 'lead')
    if (unsupported) return this.fail(run, started, unsupported, at)
    if (isDestructive(action) && !run.confirm)
      return this.fail(run, started, 'CONFIRM_REQUIRED', at)
    if (action.type === 'delay') {
      const resumeAt = delayResumeAt(action, new Date(at))
      if (resumeAt > at) {
        await this.repo.updateStep({ ...started, status: 'waiting' })
        const waiting: RunRow = { ...run, status: 'waiting', resumeAt, finishedAt: null }
        await this.repo.updateRun(waiting)
        return { run: waiting, stop: true }
      }
      await this.repo.updateStep({ ...started, status: 'succeeded', finishedAt: at })
      return { run, stop: false }
    }
    // A deal run reads the deal once per step, so a delayed step sees the deal as it is now.
    const deal =
      run.subjectType === 'deal'
        ? ((await this.options.deals?.read(run.workspaceId, run.subjectId)) ?? null)
        : null
    if (run.subjectType === 'deal' && !deal) return this.fail(run, started, 'DEAL_NOT_FOUND', at)
    if (action.type === 'send_email') {
      const lead =
        run.subjectType === 'lead' ? await this.repo.getLead(run.workspaceId, run.subjectId) : null
      const recipient = deal ? deal.contactEmail : (lead?.email ?? null)
      const blocker = emailBlocker(this.delivery(), recipient)
      if (blocker) return this.fail(run, started, blocker, at)
      await this.queueEmail(run, started, action, at, deal ? recipient : null)
      return { run, stop: false }
    }
    if (action.type === 'send_message')
      return this.fail(run, started, MESSAGE_CHANNEL_UNAVAILABLE, at)
    if (action.type === 'webhook')
      return this.deliverWebhook(run, started, action, at, deal?.subject ?? null)
    if (action.type === 'create_task' || action.type === 'complete_task')
      return this.applyWorkTask(run, started, action, at, deal)
    if (deal) return this.applyDeal(run, started, action, at, deal)
    const lead = await this.repo.getLead(run.workspaceId, run.subjectId)
    if (!lead) return this.fail(run, started, 'LEAD_NOT_FOUND', at)
    const next = await this.mutateLead(lead, action, at)
    if (!next) return this.fail(run, started, 'RECORD_NOT_PERSISTED', at)
    await this.repo.updateLead(next)
    await this.repo.updateStep({ ...started, status: 'succeeded', finishedAt: at })
    void definition
    return { run, stop: false }
  }

  /**
   * Tasks live only in the Work subsystem. The Work idempotency key is derived from run and
   * action, so a scheduler, enroll or API retry replays the original task instead of adding one.
   */
  /** Changes the deal itself: stage, owner (fixed or in turn), tags, a field or the amount. */
  private async applyDeal(
    run: RunRow,
    step: StepRow,
    action: WorkflowAction,
    at: string,
    deal: DealAutomationSnapshot,
  ): Promise<{ run: RunRow; stop: boolean }> {
    const port = this.options.deals
    if (!port) return this.fail(run, step, 'RECORD_NOT_PERSISTED', at)
    let patch: Record<string, unknown> | null = null
    if (action.type === 'change_deal_stage') patch = { stageId: action.stage }
    else if (action.type === 'change_owner' && action.record === 'deal')
      patch = { ownerId: action.ownerId }
    else if (action.type === 'assign_round_robin') {
      // The n-th run of this workflow goes to the n-th member, so turns survive restarts.
      const earlier = await this.repo.listRuns(
        run.workspaceId,
        { workflowId: run.workflowId },
        { limit: 1, offset: 0, direction: 'asc' },
      )
      const turn = Math.max(0, earlier.total - 1) % action.memberIds.length
      patch = { ownerId: action.memberIds[turn] }
    } else if (action.type === 'edit_tags' && action.record === 'deal') {
      const tags = Array.isArray(deal.subject['tags']) ? (deal.subject['tags'] as string[]) : []
      patch = { tags: tags.includes(action.tag) ? tags : [...tags, action.tag].slice(0, 20) }
    } else if (action.type === 'change_amount')
      patch = { amountMinor: action.amountMinor, currency: action.currency }
    else if (
      action.type === 'update_deal' ||
      (action.type === 'edit_record_field' && action.record === 'deal')
    ) {
      const field = action.field
      if (field === 'name' || field === 'closeDate' || field === 'lostReason')
        patch = { [field]: action.value || null }
      else patch = { properties: [{ key: field, value: action.value }] }
    }
    if (!patch) return this.fail(run, step, 'RECORD_NOT_PERSISTED', at)
    const outcome = await port.patch(run.workspaceId, run.subjectId, patch)
    if (outcome === 'not_found') return this.fail(run, step, 'DEAL_NOT_FOUND', at)
    if (outcome === 'invalid') return this.fail(run, step, 'DEAL_CHANGE_REFUSED', at)
    await this.repo.updateStep({
      ...step,
      status: 'succeeded',
      outputRef: `deal:${run.subjectId}`,
      finishedAt: at,
    })
    return { run, stop: false }
  }

  /**
   * Starts the workflows a deal change fires. Runs started by a workflow do not fire others, so
   * two workflows cannot move a deal back and forth forever. A finished run makes way for the
   * next event; a run still waiting (a delay) is left alone instead of stacking a second one.
   */
  async dispatchDealEvent(
    workspaceId: string,
    event: DealAutomationEvent,
  ): Promise<{ started: number }> {
    const port = this.options.deals
    if (!port || event.triggers.length === 0) return { started: 0 }
    return this.repo.lock(workspaceId, async () => {
      const settings = await this.repo.readSettings(workspaceId)
      if (!settings?.enabled) return { started: 0 }
      const listed = await this.repo.listWorkflows(workspaceId, {
        limit: 500,
        offset: 0,
        direction: 'asc',
        sort: 'createdAt',
      })
      const workflows = listed.items.filter((workflow) => {
        const trigger = workflow.definition.trigger
        if (!workflow.enabled || !event.triggers.includes(trigger.type)) return false
        return (
          trigger.type !== 'stage_changed' || !trigger.stageId || trigger.stageId === event.stageId
        )
      })
      if (workflows.length === 0) return { started: 0 }
      const snapshot = await port.read(workspaceId, event.dealId)
      if (!snapshot) return { started: 0 }
      let started = 0
      for (const workflow of workflows) {
        const at = this.at()
        const active = await this.repo.getActiveEnrollment(
          workspaceId,
          workflow.id,
          'deal',
          event.dealId,
        )
        if (active) {
          const waiting = await this.repo.listWaitingRuns(workspaceId, { enrollmentId: active.id })
          if (waiting.length > 0) continue
          await this.repo.updateEnrollment({
            ...active,
            state: 'unenrolled',
            endedAt: at,
            updatedAt: at,
          })
          await this.repo.insertEnrollmentEvent({
            id: this.ids(),
            workspaceId,
            enrollmentId: active.id,
            kind: 'unenrolled',
            actorId: AUTOMATION_ACTOR,
            reason: 'NEXT_EVENT',
            at,
          })
        }
        const enrollment: EnrollmentRow = {
          id: this.ids(),
          workspaceId,
          workflowId: workflow.id,
          subjectType: 'deal',
          subjectId: event.dealId,
          state: 'enrolled',
          origin: 'workflow',
          createdAt: at,
          updatedAt: at,
          endedAt: null,
        }
        if ((await this.repo.insertEnrollment(enrollment)) === 'duplicate') continue
        await this.repo.insertEnrollmentEvent({
          id: this.ids(),
          workspaceId,
          enrollmentId: enrollment.id,
          kind: 'enrolled',
          actorId: AUTOMATION_ACTOR,
          reason: event.triggers.join(','),
          at,
        })
        await this.startRun(
          workspaceId,
          workflow,
          enrollment,
          snapshot.subject,
          {
            origin: 'workflow',
            confirm: false,
            ...(event.correlationId ? { correlationId: event.correlationId } : {}),
          },
          at,
        )
        started += 1
      }
      return { started }
    })
  }

  private async applyWorkTask(
    run: RunRow,
    step: StepRow,
    action: Extract<WorkflowAction, { type: 'create_task' | 'complete_task' }>,
    at: string,
    deal: DealAutomationSnapshot | null = null,
  ): Promise<{ run: RunRow; stop: boolean }> {
    const provenance: WorkflowProvenance = {
      workflowId: run.workflowId,
      runId: run.id,
      actionId: action.id,
      subjectType: run.subjectType,
      subjectId: run.subjectId,
      correlationId: run.correlationId,
    }
    const key = `automation:${action.type}:${run.id}:${action.id}`
    const work = await this.repo.work(run.workspaceId)
    let taskId: string
    try {
      if (action.type === 'create_task') {
        const lead = deal ? null : await this.repo.getLead(run.workspaceId, run.subjectId)
        const requested = action.assigneeId ?? (deal ? deal.ownerId : lead?.assigneeId) ?? null
        const ownerId =
          requested && (await this.isActiveMember(run.workspaceId, requested)) ? requested : null
        const outcome = await work.commit({ key, hash: key }, (engine) => ({
          status: 201,
          body: engine.createTask(
            {
              title: action.title,
              type: 'todo',
              ownerId,
              // A deal's task sits on the deal card and on the board, like one a manager adds.
              ...(deal ? { associations: [{ entityType: 'deal', entityId: run.subjectId }] } : {}),
            },
            AUTOMATION_ACTOR,
            provenance,
          ),
        }))
        taskId = outcome.body.task.id
      } else {
        const outcome = await work.commit({ key, hash: key }, (engine) => ({
          status: 200,
          body: engine.completeTask(action.taskId, AUTOMATION_ACTOR, provenance),
        }))
        taskId = outcome.body.task.id
      }
    } catch (error) {
      if (error instanceof WorkError)
        return this.fail(
          run,
          step,
          error.code === 'NOT_FOUND' ? 'TASK_NOT_FOUND' : `WORK_TASK_${error.code}`,
          at,
        )
      throw error
    }
    await this.repo.updateStep({
      ...step,
      status: 'succeeded',
      outputRef: `task:${taskId}`,
      finishedAt: at,
    })
    return { run, stop: false }
  }

  private async isActiveMember(workspaceId: string, userId: string) {
    if (!this.options.isActiveMember) return false
    return this.options.isActiveMember(workspaceId, userId)
  }

  private async mutateLead(
    lead: LeadRow,
    action: WorkflowAction,
    at: string,
  ): Promise<LeadRow | null> {
    if (action.type === 'update_lead_field')
      return { ...lead, fields: { ...lead.fields, [action.field]: action.value }, updatedAt: at }
    if (action.type === 'edit_record_field' && action.record === 'lead')
      return { ...lead, fields: { ...lead.fields, [action.field]: action.value }, updatedAt: at }
    if (action.type === 'tag_lead' || (action.type === 'edit_tags' && action.record === 'lead')) {
      const tag = action.tag
      return {
        ...lead,
        tags: lead.tags.includes(tag) ? lead.tags : [...lead.tags, tag],
        updatedAt: at,
      }
    }
    if (action.type === 'set_lead_stage') return { ...lead, stage: action.stage, updatedAt: at }
    if (
      action.type === 'assign_lead' ||
      (action.type === 'change_owner' && action.record === 'lead')
    ) {
      const assigneeId = action.type === 'assign_lead' ? action.assigneeId : action.ownerId
      return { ...lead, assigneeId, status: 'assigned', updatedAt: at }
    }
    if (action.type === 'delete_lead')
      return { ...lead, status: 'rejected', deletedAt: at, updatedAt: at }
    return null
  }

  private async queueEmail(
    run: RunRow,
    step: StepRow,
    action: Extract<WorkflowAction, { type: 'send_email' }>,
    at: string,
    /** A deal run fixes its recipient (the deal's client) when the email is queued. */
    to: string | null = null,
  ) {
    const payload = JSON.stringify({
      subject: action.subject,
      delivered: false,
      ...(to ? { to } : {}),
    })
    const id = this.ids()
    await this.repo.insertOutbox({
      id,
      workspaceId: run.workspaceId,
      kind: 'email',
      status: 'pending',
      target: action.subject,
      bodyHash: hash(payload),
      payload,
      signed: false,
      attempts: [],
      runId: run.id,
      stepId: step.id,
      createdAt: at,
      updatedAt: at,
    })
    await this.repo.updateStep({
      ...step,
      status: 'outbox_pending',
      failureReason: null,
      outputRef: `outbox:${id}`,
      finishedAt: at,
    })
  }

  private async deliverWebhook(
    run: RunRow,
    step: StepRow,
    action: Extract<WorkflowAction, { type: 'webhook' }>,
    at: string,
    record: Subject | null = null,
  ): Promise<{ run: RunRow; stop: boolean }> {
    const secrets = await this.repo.listSecrets(run.workflowId)
    const secret = secrets.find((item) => item.actionId === action.id)?.secret
    if (!secret) return this.fail(run, step, 'SECRET_MISSING', at)
    const payload = JSON.stringify({
      event: 'workflow.webhook',
      runId: run.id,
      workflowId: run.workflowId,
      subjectType: run.subjectType,
      subjectId: run.subjectId,
      actionId: action.id,
      // A deal run sends the deal as it is now, so the receiver needs no second call.
      ...(record ? { record } : {}),
    })
    const signature = createHmac('sha256', secret).update(payload).digest('hex')
    let attempt = {
      at,
      outcome: 'failed',
      statusCode: null as number | null,
      error: 'TRANSPORT_ABSENT' as string | null,
    }
    if (this.webhook) {
      try {
        const response = await this.webhook({
          url: action.url,
          body: payload,
          headers: {
            'content-type': 'application/json',
            'x-aera-signature': `sha256=${signature}`,
          },
        })
        const ok = response.status >= 200 && response.status < 300
        attempt = {
          at,
          outcome: ok ? 'succeeded' : 'failed',
          statusCode: response.status,
          error: ok ? null : `HTTP_${response.status}`,
        }
      } catch (error) {
        const code =
          error instanceof Error && error.message === 'SSRF_BLOCKED'
            ? 'SSRF_BLOCKED'
            : 'TRANSPORT_FAILED'
        attempt = { at, outcome: 'failed', statusCode: null, error: code }
      }
    }
    await this.repo.insertOutbox({
      id: this.ids(),
      workspaceId: run.workspaceId,
      kind: 'webhook',
      status: attempt.outcome === 'succeeded' ? 'succeeded' : 'failed',
      target: action.url,
      bodyHash: hash(payload),
      payload,
      signed: true,
      attempts: [attempt],
      runId: run.id,
      stepId: step.id,
      createdAt: at,
      updatedAt: at,
    })
    if (attempt.outcome !== 'succeeded') {
      const reason = attempt.error ?? 'WEBHOOK_FAILED'
      const backoff = WEBHOOK_RETRY_BACKOFF_SECONDS[step.retryCount]
      if (transientWebhookError(reason) && backoff !== undefined) {
        // The receiver may be briefly down: the same step runs again later on its own, and
        // every attempt stays in the outbox history with its status code.
        await this.repo.updateStep({
          ...step,
          status: 'queued',
          failureReason: reason,
          retryCount: step.retryCount + 1,
        })
        const waiting: RunRow = {
          ...run,
          status: 'waiting',
          failureReason: reason,
          resumeAt: new Date(Date.parse(at) + backoff * 1000).toISOString(),
          finishedAt: null,
        }
        await this.repo.updateRun(waiting)
        return { run: waiting, stop: true }
      }
      return this.fail(run, step, reason, at)
    }
    await this.repo.updateStep({ ...step, status: 'succeeded', finishedAt: at })
    return { run: { ...run, failureReason: null }, stop: false }
  }

  private async cancelRun(run: RunRow, reason: string): Promise<RunRow> {
    const at = this.at()
    for (const step of await this.repo.listSteps(run.id))
      if (step.status === 'queued' || step.status === 'waiting')
        await this.repo.updateStep({
          ...step,
          status: 'skipped',
          failureReason: reason,
          finishedAt: at,
        })
    const cancelled: RunRow = {
      ...run,
      status: 'cancelled',
      failureReason: reason,
      resumeAt: null,
      finishedAt: at,
    }
    await this.repo.updateRun(cancelled)
    return cancelled
  }

  private async cancelWaiting(
    workspaceId: string,
    filter: { workflowId?: string; enrollmentId?: string },
    reason: string,
  ) {
    const cancelled: RunRow[] = []
    for (const run of await this.repo.listWaitingRuns(workspaceId, filter))
      cancelled.push(await this.cancelRun(run, reason))
    return cancelled
  }

  private async fail(run: RunRow, step: StepRow, reason: string, at: string) {
    await this.repo.updateStep({
      ...step,
      status: 'failed',
      failureReason: reason,
      finishedAt: at,
      retryCount: step.retryCount,
    })
    const failed: RunRow = {
      ...run,
      status: 'failed',
      failureReason: reason,
      resumeAt: null,
      finishedAt: at,
    }
    await this.repo.updateRun(failed)
    return { run: failed, stop: true }
  }

  async unenroll(workspaceId: string, enrollmentId: string, actorId: string, reason: string) {
    return this.repo.lock(workspaceId, async () => {
      await this.enabled(workspaceId, true)
      const enrollment = await this.repo.getEnrollment(workspaceId, enrollmentId)
      if (!enrollment) throw new AutomationError(404, 'ENROLLMENT_NOT_FOUND', { workspaceId })
      if (enrollment.state === 'unenrolled') {
        return {
          workspaceId,
          status: 200,
          body: {
            enrollment,
            events: await this.repo.listEnrollmentEvents(workspaceId, enrollment.id),
          },
          audits: [],
          replayed: false,
        }
      }
      const at = this.at()
      const ended: EnrollmentRow = {
        ...enrollment,
        state: 'unenrolled',
        endedAt: at,
        updatedAt: at,
      }
      await this.repo.updateEnrollment(ended)
      const cancelled = await this.cancelWaiting(
        workspaceId,
        { enrollmentId: enrollment.id },
        'UNENROLLED',
      )
      await this.repo.insertEnrollmentEvent({
        id: this.ids(),
        workspaceId,
        enrollmentId: enrollment.id,
        kind: 'unenrolled',
        actorId,
        reason,
        at,
      })
      return {
        workspaceId,
        status: 200,
        body: {
          enrollment: ended,
          events: await this.repo.listEnrollmentEvents(workspaceId, enrollment.id),
        },
        audits: [
          audit('enrollment_ended', 'enrollment', enrollment.id, { reason }),
          ...cancelled.map((run) =>
            audit('run_recorded', 'run', run.id, {
              status: 'cancelled',
              failureReason: 'UNENROLLED',
            }),
          ),
        ],
        replayed: false,
      }
    })
  }

  async listEnrollments(workspaceId: string, workflowId: string | null, query: PageQuery) {
    await this.enabled(workspaceId)
    const page = await this.repo.listEnrollments(workspaceId, workflowId, query)
    return { workspaceId, status: 200, body: page, audits: [], replayed: false }
  }

  async listRuns(workspaceId: string, filter: RunFilter, query: PageQuery) {
    await this.enabled(workspaceId)
    const page = await this.repo.listRuns(workspaceId, filter, query)
    const items = await this.runViews(workspaceId, page.items)
    return { workspaceId, status: 200, body: { ...page, items }, audits: [], replayed: false }
  }

  async getRun(workspaceId: string, runId: string) {
    await this.enabled(workspaceId)
    const run = await this.repo.getRun(workspaceId, runId)
    if (!run) throw new AutomationError(404, 'RUN_NOT_FOUND', { workspaceId })
    const steps = await this.repo.listSteps(run.id)
    const [view] = await this.runViews(workspaceId, [run])
    const deliveries = await this.repo.listOutbox(
      workspaceId,
      { limit: 100, offset: 0, direction: 'asc' },
      { runId: run.id },
    )
    const workflow = await this.repo.getWorkflow(workspaceId, run.workflowId)
    return {
      workspaceId,
      status: 200,
      body: {
        ...view!,
        steps,
        deliveries: deliveries.items.map((item) => this.outboxDto(item)),
        controls: this.runControls(run, steps, workflow),
      },
      audits: [],
      replayed: false,
    }
  }

  private async runViews(workspaceId: string, runs: readonly RunRow[]) {
    const workflowIds = [...new Set(runs.map((run) => run.workflowId))]
    const leadIds = [
      ...new Set(runs.filter((run) => run.subjectType === 'lead').map((run) => run.subjectId)),
    ]
    const [names, leads] = await Promise.all([
      this.repo.workflowNames(workspaceId, workflowIds),
      this.repo.leadLabels(workspaceId, leadIds),
    ])
    return runs.map((run) => {
      const lead = run.subjectType === 'lead' ? leads.get(run.subjectId) : undefined
      return {
        ...this.runDto(run),
        workflowName: names.get(run.workflowId) ?? null,
        subject: {
          type: run.subjectType,
          id: run.subjectId,
          name: lead?.name ?? null,
          email: lead?.email ?? null,
          state: lead === undefined ? 'missing' : lead.deleted ? 'deleted' : 'active',
        },
      }
    })
  }

  /** What a client may offer for this run; the matching endpoint enforces the same rules. */
  private runControls(run: RunRow, steps: readonly StepRow[], workflow: WorkflowRow | null) {
    const failed = steps.find((step) => step.status === 'failed')
    let retry: 'available' | 'confirm_required' | 'unavailable' = 'unavailable'
    let retryBlockedBy: string | null = null
    if (run.status !== 'failed' || !failed) retryBlockedBy = 'RUN_NOT_FAILED'
    else if (run.origin === 'ai') retryBlockedBy = 'UNATTENDED_ORIGIN_REFUSED'
    else if (!workflow) retryBlockedBy = 'WORKFLOW_NOT_FOUND'
    else if (failed.retryCount >= RUN_RETRY_LIMIT) retryBlockedBy = 'RETRY_EXHAUSTED'
    else if (failed.failureReason && CONFIRM_RETRY_REASONS.has(failed.failureReason))
      retry = 'confirm_required'
    else retry = 'available'
    const at = this.at()
    return {
      retry,
      retryBlockedBy,
      resumeDue:
        run.status === 'waiting' &&
        workflow?.enabled === true &&
        (run.resumeAt === null || run.resumeAt <= at),
      workflowEnabled: workflow?.enabled ?? false,
    }
  }

  private runDto(run: RunRow) {
    return {
      id: run.id,
      workflowId: run.workflowId,
      enrollmentId: run.enrollmentId,
      subjectType: run.subjectType,
      subjectId: run.subjectId,
      status: run.status,
      failureReason: run.failureReason,
      origin: run.origin,
      confirm: run.confirm,
      correlationId: run.correlationId,
      resumeAt: run.resumeAt,
      resumeAttempts: run.resumeAttempts,
      lastResumeError: run.lastResumeError,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
    }
  }

  async retryRun(workspaceId: string, runId: string, confirm: boolean) {
    return this.repo.lock(workspaceId, async () => {
      await this.enabled(workspaceId, true)
      const run = await this.repo.getRun(workspaceId, runId)
      if (!run) throw new AutomationError(404, 'RUN_NOT_FOUND', { workspaceId })
      if (run.origin === 'ai')
        throw new AutomationError(403, 'UNATTENDED_ORIGIN_REFUSED', { workspaceId })
      if (run.status === 'cancelled')
        throw new AutomationError(409, 'RUN_CANCELLED', { workspaceId })
      const workflow = await this.repo.getWorkflow(workspaceId, run.workflowId)
      if (!workflow) throw new AutomationError(404, 'WORKFLOW_NOT_FOUND', { workspaceId })
      const steps = await this.repo.listSteps(run.id)
      const failed = steps.find((step) => step.status === 'failed')
      if (!failed)
        return { workspaceId, status: 200, body: this.runDto(run), audits: [], replayed: false }
      if (failed.failureReason && CONFIRM_RETRY_REASONS.has(failed.failureReason) && !confirm)
        throw new AutomationError(409, 'CONFIRM_REQUIRED', { workspaceId })
      if (failed.retryCount >= RUN_RETRY_LIMIT) {
        const outcome = await this.fail(run, failed, 'RETRY_EXHAUSTED', this.at())
        return {
          workspaceId,
          status: 409,
          body: { ...this.runDto(outcome.run), steps: await this.repo.listSteps(run.id) },
          audits: [],
          replayed: false,
        }
      }
      const at = this.at()
      const retried = {
        ...failed,
        status: 'queued' as const,
        retryCount: failed.retryCount + 1,
        failureReason: null,
        finishedAt: null,
      }
      await this.repo.updateStep(retried)
      const confirmed = confirm
        ? {
            ...run,
            confirm: true,
            status: 'waiting' as const,
            failureReason: null,
            finishedAt: null,
          }
        : { ...run, status: 'waiting' as const, failureReason: null, finishedAt: null }
      await this.repo.updateRun(confirmed)
      const finished = await this.execute(confirmed, run.definition ?? workflow.definition, at)
      return {
        workspaceId,
        status: 200,
        body: { ...this.runDto(finished), steps: await this.repo.listSteps(run.id) },
        audits: [
          audit('run_recorded', 'run', run.id, {
            status: finished.status,
            retry: true,
            failureReason: finished.failureReason,
          }),
        ],
        replayed: false,
      }
    })
  }

  async resumeDue(workspaceId: string) {
    return this.repo.lock(workspaceId, async () => {
      await this.enabled(workspaceId, true)
      const resumed = await this.resumeDueLocked(workspaceId)
      return {
        workspaceId,
        status: 200,
        body: { resumed },
        audits: resumed.map((run) =>
          audit('run_recorded', 'run', run.id, { status: run.status, resumed: true }),
        ),
        replayed: false,
      }
    })
  }

  /** Workspaces the unattended scheduler should visit, oldest due run first. */
  async dueWorkspaces(limit: number, exclude: readonly string[] = []) {
    return this.repo.listDueWorkspaces(this.at(), limit, exclude)
  }

  /**
   * Unattended resume for one workspace. Each run executes in its own transaction under a
   * non-blocking workspace lock: when another replica holds it, this pass leaves the workspace
   * alone. A run whose execution throws is rolled back, retried with backoff and failed after
   * `RESUME_MAX_ATTEMPTS`, so one poison run cannot stall the queue.
   */
  async resumeDueUnattended(workspaceId: string, limit: number): Promise<UnattendedResume> {
    const report: UnattendedResume = {
      workspaceId,
      busy: false,
      resumed: [],
      failed: [],
      refused: [],
      audits: [],
    }
    const settings = await this.repo.readSettings(workspaceId)
    if (!settings?.enabled) return report
    const due = await this.repo.listDueRuns(workspaceId, this.at(), limit)
    for (const candidate of due) {
      let outcome: Awaited<ReturnType<AutomationService['resumeOne']>> | 'busy'
      try {
        const locked = await this.repo.tryLock(workspaceId, () =>
          this.resumeOne(workspaceId, candidate.id),
        )
        outcome = locked.acquired ? locked.value : 'busy'
      } catch (error) {
        const failure = await this.recordResumeFailure(workspaceId, candidate.id, error)
        if (failure) {
          report.failed.push(failure)
          report.audits.push(
            audit('run_recorded', 'run', failure.runId, {
              status: failure.status,
              resumed: true,
              failureReason: failure.error,
              resumeAttempts: failure.attempts,
            }),
          )
        }
        continue
      }
      if (outcome === 'busy') {
        report.busy = true
        break
      }
      if (!outcome) continue
      if (outcome.refused) {
        report.refused.push(outcome.run.id)
        report.audits.push(
          audit('automation_origin_refused', 'run', outcome.run.id, {
            origin: outcome.run.origin,
            subjectId: outcome.run.subjectId,
          }),
        )
        continue
      }
      report.resumed.push(this.runDto(outcome.run))
      report.audits.push(
        audit('run_recorded', 'run', outcome.run.id, {
          status: outcome.run.status,
          resumed: true,
          unattended: true,
        }),
      )
    }
    return report
  }

  private async resumeOne(
    workspaceId: string,
    runId: string,
  ): Promise<{ run: RunRow; refused: boolean } | null> {
    const at = this.at()
    const run = await this.repo.getRun(workspaceId, runId)
    if (!run || run.status !== 'waiting' || (run.resumeAt !== null && run.resumeAt > at))
      return null
    const settings = await this.repo.readSettings(run.workspaceId)
    if (!settings?.enabled) return null
    const workflow = await this.repo.getWorkflow(run.workspaceId, run.workflowId)
    if (!workflow?.enabled)
      return { run: await this.cancelRun(run, 'WORKFLOW_DISABLED'), refused: false }
    const enrollment = await this.repo.getEnrollment(run.workspaceId, run.enrollmentId)
    if (enrollment?.state === 'unenrolled')
      return { run: await this.cancelRun(run, 'UNENROLLED'), refused: false }
    if (run.origin === 'ai') {
      const refused: RunRow = {
        ...run,
        status: 'failed',
        failureReason: 'UNATTENDED_ORIGIN_REFUSED',
        resumeAt: null,
        finishedAt: at,
      }
      await this.repo.updateRun(refused)
      return { run: refused, refused: true }
    }
    return {
      run: await this.execute(run, run.definition ?? workflow.definition, at),
      refused: false,
    }
  }

  private async recordResumeFailure(workspaceId: string, runId: string, error: unknown) {
    const message = (error instanceof Error ? error.message : 'unknown error')
      .replace(/[\r\n\0]/g, ' ')
      .slice(0, 300)
    return this.repo.lock(workspaceId, async () => {
      const run = await this.repo.getRun(workspaceId, runId)
      if (!run || run.status !== 'waiting') return null
      const at = this.at()
      const attempts = run.resumeAttempts + 1
      const exhausted = attempts >= RESUME_MAX_ATTEMPTS
      const next: RunRow = exhausted
        ? {
            ...run,
            status: 'failed',
            failureReason: 'RESUME_RETRY_EXHAUSTED',
            resumeAttempts: attempts,
            lastResumeError: message,
            resumeAt: null,
            finishedAt: at,
          }
        : {
            ...run,
            resumeAttempts: attempts,
            lastResumeError: message,
            resumeAt: new Date(
              Date.parse(at) + RESUME_BACKOFF_MS * 2 ** (attempts - 1),
            ).toISOString(),
          }
      await this.repo.updateRun(next)
      return {
        runId,
        status: next.status,
        attempts,
        error: exhausted ? 'RESUME_RETRY_EXHAUSTED' : 'RESUME_FAILED',
        nextResumeAt: next.resumeAt,
      }
    })
  }

  private async resumeDueLocked(workspaceId: string) {
    const due = await this.repo.listDueRuns(workspaceId, this.at(), 20)
    const resumed: RunRow[] = []
    for (const run of due) {
      const workflow = await this.repo.getWorkflow(workspaceId, run.workflowId)
      const enrollment = await this.repo.getEnrollment(workspaceId, run.enrollmentId)
      if (!workflow?.enabled) resumed.push(await this.cancelRun(run, 'WORKFLOW_DISABLED'))
      else if (enrollment?.state === 'unenrolled')
        resumed.push(await this.cancelRun(run, 'UNENROLLED'))
      else resumed.push(await this.execute(run, run.definition ?? workflow.definition, this.at()))
    }
    return resumed.map((run) => this.runDto(run))
  }

  async saveRule(
    workspaceId: string,
    input: {
      id?: string
      name: string
      enabled: boolean
      priority: number
      sourceType: string | null
      assigneeId: string | null
      workflowId: string | null
    },
  ) {
    const name = input.name.trim()
    if (name.length === 0 || name.length > 120)
      throw new AutomationError(400, 'VALIDATION_FAILED', { fields: { name: 'REQUIRED' } })
    if (!Number.isInteger(input.priority) || input.priority < 0 || input.priority > 1000)
      throw new AutomationError(400, 'VALIDATION_FAILED', { fields: { priority: 'INVALID' } })
    if (
      input.sourceType &&
      !LEAD_SOURCE_TYPES.includes(input.sourceType as (typeof LEAD_SOURCE_TYPES)[number])
    )
      throw new AutomationError(400, 'VALIDATION_FAILED', { fields: { sourceType: 'INVALID' } })
    return this.repo.lock(workspaceId, async () => {
      await this.enabled(workspaceId, true)
      if (input.workflowId && !(await this.repo.getWorkflow(workspaceId, input.workflowId)))
        throw new AutomationError(404, 'WORKFLOW_NOT_FOUND', { workspaceId })
      const at = this.at()
      const existing = input.id ? await this.repo.getRule(workspaceId, input.id) : null
      if (input.id && !existing)
        throw new AutomationError(404, 'ROUTING_RULE_NOT_FOUND', { workspaceId })
      const row: RuleRow = {
        id: existing?.id ?? this.ids(),
        workspaceId,
        name,
        enabled: input.enabled,
        priority: input.priority,
        sourceType: input.sourceType,
        assigneeId: input.assigneeId,
        workflowId: input.workflowId,
        createdAt: existing?.createdAt ?? at,
        updatedAt: at,
      }
      if (existing) await this.repo.updateRule(row)
      else await this.repo.insertRule(row)
      return {
        workspaceId,
        status: existing ? 200 : 201,
        body: row,
        audits: [
          audit('routing_rule_saved', 'routing_rule', row.id, {
            enabled: row.enabled,
            priority: row.priority,
            sourceType: row.sourceType,
            workflowId: row.workflowId,
            assigneeId: row.assigneeId,
          }),
        ],
        replayed: false,
      }
    })
  }

  async listRules(workspaceId: string) {
    await this.enabled(workspaceId)
    const items = await this.repo.listRules(workspaceId)
    return {
      workspaceId,
      status: 200,
      body: { items, total: items.length },
      audits: [],
      replayed: false,
    }
  }

  async createLead(
    workspaceId: string,
    input: {
      sourceType: string
      sourceName: string
      email?: string | null
      phone?: string | null
      name?: string | null
      attribution?: unknown
      dedupKey?: string | null
      fields?: Record<string, string>
    },
    idempotency: { key: string | null; hash: string | null },
    actorId: string,
  ) {
    if (!LEAD_SOURCE_TYPES.includes(input.sourceType as (typeof LEAD_SOURCE_TYPES)[number]))
      throw new AutomationError(400, 'VALIDATION_FAILED', { fields: { sourceType: 'INVALID' } })
    if (!INGESTED_LEAD_SOURCES.includes(input.sourceType as (typeof INGESTED_LEAD_SOURCES)[number]))
      throw new AutomationError(422, 'CHANNEL_NOT_INGESTED', {
        fields: { sourceType: input.sourceType },
      })
    const sourceName = input.sourceName.trim()
    if (sourceName.length === 0 || sourceName.length > 120)
      throw new AutomationError(400, 'VALIDATION_FAILED', { fields: { sourceName: 'REQUIRED' } })
    return this.repo.lock(workspaceId, () =>
      this.remembered(workspaceId, 'lead.create', idempotency.key, idempotency.hash, async () => {
        await this.enabled(workspaceId, true)
        const created = await this.insertLead(workspaceId, {
          sourceType: input.sourceType,
          sourceName,
          email: input.email ?? null,
          phone: input.phone ?? null,
          name: input.name ?? null,
          attribution: parseAttribution(input.attribution),
          explicitKey: input.dedupKey ?? null,
          fields: input.fields ?? {},
          submissionId: null,
          actorId,
        })
        return {
          workspaceId,
          status: created.duplicate ? 200 : 201,
          body: { lead: leadDto(created.lead), duplicate: created.duplicate },
          audits: created.audits,
          replayed: false,
        }
      }),
    )
  }

  private async insertLead(
    workspaceId: string,
    input: {
      sourceType: string
      sourceName: string
      email: string | null
      phone: string | null
      name: string | null
      attribution: Attribution
      explicitKey: string | null
      fields: Record<string, string>
      submissionId: string | null
      actorId: string
    },
  ) {
    const at = this.at()
    const id = this.ids()
    const identity = leadDedupKey(
      input.sourceType,
      { email: input.email, phone: input.phone },
      input.explicitKey,
    )
    const dedupKey = identity ?? `solo:${id}`
    const lead: LeadRow = {
      id,
      workspaceId,
      sourceType: input.sourceType,
      sourceName: input.sourceName,
      status: 'new',
      dedupKey,
      assigneeId: null,
      email: input.email,
      phone: input.phone,
      name: input.name,
      attribution: input.attribution,
      fields: input.fields,
      tags: [],
      stage: null,
      submissionId: input.submissionId,
      routingRuleId: null,
      deletedAt: null,
      createdAt: at,
      updatedAt: at,
    }
    const outcome = identity ? await this.repo.insertLead(lead) : 'created'
    if (!identity) await this.repo.insertLead(lead)
    if (outcome === 'duplicate') {
      const existing = await this.repo.getLeadByDedup(workspaceId, dedupKey)
      if (!existing) throw new AutomationError(409, 'DEDUP_CONFLICT', { workspaceId })
      return { lead: existing, duplicate: true, audits: [] as AutomationAudit[] }
    }
    const routed = await this.route(workspaceId, lead, input.actorId)
    return {
      lead: routed.lead,
      duplicate: false,
      audits: [
        audit('lead_recorded', 'lead', routed.lead.id, {
          sourceType: routed.lead.sourceType,
          sourceName: routed.lead.sourceName,
          duplicate: false,
          routingRuleId: routed.lead.routingRuleId,
        }),
        ...routed.audits,
      ],
    }
  }

  private async route(workspaceId: string, lead: LeadRow, actorId: string) {
    const rules = await this.repo.listRules(workspaceId)
    const rule = rules.find(
      (item) => item.enabled && (item.sourceType === null || item.sourceType === lead.sourceType),
    )
    const audits: AutomationAudit[] = []
    let current = lead
    if (!rule) return { lead: current, audits }
    if (rule.assigneeId) {
      current = {
        ...current,
        assigneeId: rule.assigneeId,
        status: 'assigned',
        routingRuleId: rule.id,
        updatedAt: this.at(),
      }
      await this.repo.updateLead(current)
      audits.push(
        audit('lead_decided', 'lead', current.id, {
          decision: 'assign',
          assigneeId: rule.assigneeId,
          routingRuleId: rule.id,
        }),
      )
    } else {
      current = { ...current, routingRuleId: rule.id, updatedAt: this.at() }
      await this.repo.updateLead(current)
    }
    audits.push(
      audit('routing_rule_saved', 'routing_rule', rule.id, {
        applied: true,
        leadId: current.id,
        workflowId: rule.workflowId,
      }),
    )
    if (rule.workflowId) {
      const workflow = await this.repo.getWorkflow(workspaceId, rule.workflowId)
      if (workflow?.enabled) {
        const enrolled = await this.enrollLocked(workspaceId, {
          workflowId: workflow.id,
          subjectType: 'lead',
          subjectId: current.id,
          origin: 'workflow',
          confirm: false,
          actorId,
        })
        audits.push(...enrolled.audits)
      }
    }
    return { lead: current, audits }
  }

  async decideLead(
    workspaceId: string,
    leadId: string,
    decision: 'accept' | 'reject' | 'assign',
    assigneeId: string | null,
  ) {
    if (decision === 'assign' && !assigneeId)
      throw new AutomationError(400, 'VALIDATION_FAILED', { fields: { assigneeId: 'REQUIRED' } })
    return this.repo.lock(workspaceId, async () => {
      await this.enabled(workspaceId, true)
      const lead = await this.repo.getLead(workspaceId, leadId)
      if (!lead) throw new AutomationError(404, 'LEAD_NOT_FOUND', { workspaceId })
      const at = this.at()
      const status: LeadStatus =
        decision === 'accept' ? 'accepted' : decision === 'reject' ? 'rejected' : 'assigned'
      const updated: LeadRow = {
        ...lead,
        status,
        assigneeId: decision === 'assign' ? assigneeId : lead.assigneeId,
        updatedAt: at,
      }
      await this.repo.updateLead(updated)
      return {
        workspaceId,
        status: 200,
        body: { lead: leadDto(updated), counts: await this.repo.countLeads(workspaceId) },
        audits: [
          audit('lead_decided', 'lead', lead.id, {
            decision,
            status,
            assigneeId: updated.assigneeId,
          }),
        ],
        replayed: false,
      }
    })
  }

  async listLeads(workspaceId: string, query: Page & { sort: 'createdAt' | 'status' }) {
    await this.enabled(workspaceId)
    if (query.status && !LEAD_STATUSES.includes(query.status as LeadStatus))
      throw new AutomationError(400, 'VALIDATION_FAILED', { fields: { status: 'INVALID' } })
    if (
      query.sourceType &&
      !LEAD_SOURCE_TYPES.includes(query.sourceType as (typeof LEAD_SOURCE_TYPES)[number])
    )
      throw new AutomationError(400, 'VALIDATION_FAILED', { fields: { sourceType: 'INVALID' } })
    const page = await this.repo.listLeads(workspaceId, {
      limit: query.limit,
      offset: query.offset,
      direction: query.direction,
      sort: query.sort,
      ...(query.status ? { status: query.status } : {}),
      ...(query.sourceType ? { sourceType: query.sourceType } : {}),
    })
    return {
      workspaceId,
      status: 200,
      body: { ...page, items: page.items.map(leadDto) },
      audits: [],
      replayed: false,
    }
  }

  async countLeads(workspaceId: string) {
    await this.enabled(workspaceId)
    const counts = await this.repo.countLeads(workspaceId)
    return { workspaceId, status: 200, body: counts, audits: [], replayed: false }
  }

  async saveForm(
    workspaceId: string,
    input: { id?: string; enabled: boolean; definition: unknown },
    idempotency: { key: string | null; hash: string | null },
  ) {
    const parsed = parseFormDefinition(input.definition)
    if (!parsed.ok) throw new AutomationError(400, 'VALIDATION_FAILED', { fields: parsed.fields })
    return this.repo.lock(workspaceId, () =>
      this.remembered(workspaceId, 'form.save', idempotency.key, idempotency.hash, async () => {
        await this.enabled(workspaceId, true)
        if (
          parsed.value.workflowId &&
          !(await this.repo.getWorkflow(workspaceId, parsed.value.workflowId))
        )
          throw new AutomationError(404, 'WORKFLOW_NOT_FOUND', { workspaceId })
        const at = this.at()
        const existing = input.id ? await this.repo.getForm(workspaceId, input.id) : null
        if (input.id && !existing) throw new AutomationError(404, 'FORM_NOT_FOUND', { workspaceId })
        const row: FormRow = {
          id: existing?.id ?? this.ids(),
          workspaceId,
          name: parsed.value.name,
          fields: parsed.value.fields,
          layout: parsed.value.layout,
          requestedMap: parsed.value.requestedMap,
          workflowId: parsed.value.workflowId ?? null,
          publicId: existing?.publicId ?? this.ids(),
          enabled: input.enabled,
          createdAt: existing?.createdAt ?? at,
          updatedAt: at,
        }
        if (existing) await this.repo.updateForm(row)
        else await this.repo.insertForm(row)
        return {
          workspaceId,
          status: existing ? 200 : 201,
          body: this.formDto(row),
          audits: [
            audit('form_saved', 'form', row.id, {
              name: row.name,
              enabled: row.enabled,
              requestedMap: row.requestedMap,
            }),
          ],
          replayed: false,
        }
      }),
    )
  }

  private formDto(form: FormRow) {
    return {
      id: form.id,
      name: form.name,
      fields: form.fields,
      layout: form.layout,
      requestedMap: form.requestedMap,
      persistedMap: 'lead' as const,
      workflowId: form.workflowId,
      publicId: form.publicId,
      enabled: form.enabled,
      createdAt: form.createdAt,
      updatedAt: form.updatedAt,
    }
  }

  async listForms(workspaceId: string, query: PageQuery & { sort: 'createdAt' | 'name' }) {
    await this.enabled(workspaceId)
    const page = await this.repo.listForms(workspaceId, query)
    return {
      workspaceId,
      status: 200,
      body: { ...page, items: page.items.map((form) => this.formDto(form)) },
      audits: [],
      replayed: false,
    }
  }

  async listSubmissions(workspaceId: string, formId: string, query: PageQuery) {
    await this.enabled(workspaceId)
    const form = await this.repo.getForm(workspaceId, formId)
    if (!form) throw new AutomationError(404, 'FORM_NOT_FOUND', { workspaceId })
    const page = await this.repo.listSubmissions(workspaceId, formId, query)
    return {
      workspaceId,
      status: 200,
      body: {
        ...page,
        items: page.items.map((item) => ({
          id: item.id,
          createdAt: item.createdAt,
          values: item.values,
          attribution: item.attribution,
          duplicate: item.duplicate,
          requestedMap: form.requestedMap,
          mappedRecord: { type: 'lead' as const, id: item.leadId },
        })),
      },
      audits: [],
      replayed: false,
    }
  }

  async publicForm(publicId: string) {
    const form = await this.repo.getFormByPublicId(publicId)
    if (!form?.enabled) throw new AutomationError(404, 'FORM_NOT_FOUND')
    const settings = await this.repo.readSettings(form.workspaceId)
    if (!settings?.enabled) throw new AutomationError(404, 'FORM_NOT_FOUND')
    return {
      workspaceId: form.workspaceId,
      status: 200,
      body: publicForm(form),
      audits: [],
      replayed: false,
    }
  }

  async submitPublic(
    publicId: string,
    body: unknown,
    idempotency: { key: string | null; hash: string | null },
  ) {
    const form = await this.repo.getFormByPublicId(publicId)
    if (!form?.enabled) throw new AutomationError(404, 'FORM_NOT_FOUND')
    const parsed = validateSubmission(
      {
        name: form.name,
        fields: form.fields,
        layout: form.layout,
        requestedMap: form.requestedMap,
        ...(form.workflowId ? { workflowId: form.workflowId } : {}),
      },
      body,
    )
    if (!parsed.ok) throw new AutomationError(400, 'VALIDATION_FAILED', { fields: parsed.fields })
    return this.repo.lock(form.workspaceId, () =>
      this.remembered(
        form.workspaceId,
        `form.submit.${publicId}`,
        idempotency.key,
        idempotency.hash,
        async () => {
          const current = await this.repo.getForm(form.workspaceId, form.id)
          const settings = await this.repo.readSettings(form.workspaceId)
          if (!current?.enabled || !settings?.enabled)
            throw new AutomationError(404, 'FORM_NOT_FOUND')
          await this.resumeDueLocked(form.workspaceId)
          const contact = contactOf(current.fields, parsed.value.values)
          const submissionId = this.ids()
          const created = await this.insertLead(form.workspaceId, {
            sourceType: 'form',
            sourceName: current.name,
            email: contact.email,
            phone: contact.phone,
            name: contact.name,
            attribution: parsed.value.attribution,
            explicitKey: null,
            fields: parsed.value.values,
            submissionId,
            actorId: 'system:public-form',
          })
          const at = this.at()
          await this.repo.insertSubmission({
            id: submissionId,
            workspaceId: form.workspaceId,
            formId: current.id,
            values: parsed.value.values,
            attribution: parsed.value.attribution,
            consent: true,
            leadId: created.lead.id,
            duplicate: created.duplicate,
            createdAt: at,
          })
          if (!created.duplicate && created.lead.submissionId !== submissionId) {
            await this.repo.updateLead({ ...created.lead, submissionId, updatedAt: at })
          }
          const audits = [
            ...created.audits,
            audit('form_submitted', 'form_submission', submissionId, {
              formId: current.id,
              leadId: created.lead.id,
              duplicate: created.duplicate,
              persistedMap: 'lead',
              requestedMap: current.requestedMap,
            }),
          ]
          if (!created.duplicate && current.workflowId) {
            const workflow = await this.repo.getWorkflow(form.workspaceId, current.workflowId)
            const trigger = workflow?.definition.trigger.type
            const formMatches =
              !workflow?.definition.trigger.formId ||
              workflow.definition.trigger.formId === current.id
            if (
              workflow?.enabled &&
              formMatches &&
              (trigger === 'form_submitted' || trigger === 'inbound_received')
            ) {
              const enrolled = await this.enrollLocked(form.workspaceId, {
                workflowId: workflow.id,
                subjectType: 'lead',
                subjectId: created.lead.id,
                origin: 'workflow',
                confirm: false,
                correlationId: submissionId,
                actorId: 'system:public-form',
              })
              audits.push(...enrolled.audits)
            }
          }
          return {
            workspaceId: form.workspaceId,
            status: 201,
            body: { submissionId, accepted: true, duplicate: created.duplicate },
            audits,
            replayed: false,
          }
        },
      ),
    )
  }

  /**
   * Compatibility view over canonical Work tasks that workflows created. The Work API
   * (`/workspaces/:id/tasks`) is the authority; this keeps the older automation shape.
   */
  async listTasks(workspaceId: string, query: PageQuery) {
    await this.enabled(workspaceId)
    const work = await this.repo.work(workspaceId)
    const body = await work.read((engine) => {
      const state = engine.snapshot()
      const linked = (taskId: string, type: string) =>
        state.links.find(
          (link) => link.fromType === 'task' && link.fromId === taskId && link.toType === type,
        )?.toId ?? null
      const rows = state.tasks
        .filter((task) => task.origin === 'workflow')
        .sort((a, b) => {
          const order = a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
          return query.direction === 'asc' ? order : -order
        })
        .map((task) => ({
          id: task.id,
          workTaskId: task.id,
          workspaceId,
          title: task.title,
          assigneeId: task.ownerId,
          leadId: linked(task.id, 'lead'),
          workflowId: linked(task.id, WORKFLOW_LINK_TYPES.workflow),
          runId: linked(task.id, WORKFLOW_LINK_TYPES.run),
          status: task.status === 'completed' ? 'done' : task.status,
          legacy: linked(task.id, LEGACY_TASK_LINK) !== null,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
        }))
      return {
        total: rows.length,
        items: rows.slice(query.offset, query.offset + query.limit),
      }
    })
    return { workspaceId, status: 200, body, audits: [], replayed: false }
  }

  async listOutbox(workspaceId: string, query: PageQuery, filter: OutboxFilter = {}) {
    await this.enabled(workspaceId)
    const page = await this.repo.listOutbox(workspaceId, query, filter)
    return {
      workspaceId,
      status: 200,
      body: {
        ...page,
        items: page.items.map((item) => this.outboxDto(item)),
      },
      audits: [],
      replayed: false,
    }
  }

  private outboxDto(item: OutboxRow) {
    const last = item.attempts.at(-1) ?? null
    const accepted = item.attempts.findLast((attempt) => attempt.outcome.startsWith('accepted:'))
    return {
      id: item.id,
      kind: item.kind,
      status: item.status,
      target: item.target,
      signed: item.signed,
      attempts: item.attempts,
      /** Core never observes final delivery to a person; see `status` and `acceptanceId`. */
      delivered: false,
      runId: item.runId,
      stepId: item.stepId,
      subject: item.kind === 'email' ? emailSubject(item.payload) : null,
      recipient:
        item.kind === 'webhook'
          ? item.target
          : item.kind === 'email' && item.status === 'succeeded'
            ? item.target
            : null,
      acceptanceId: accepted ? accepted.outcome.slice('accepted:'.length) : null,
      acceptedAt: accepted?.at ?? null,
      providerError: item.status === 'failed' ? (last?.error ?? null) : null,
      lastStatusCode: last?.statusCode ?? null,
      lastAttemptAt: last?.at ?? null,
      attemptCount: item.attempts.length,
      nextAttemptAt: null,
      retryable: this.outboxRetryBlocker(item) === null,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    }
  }

  private outboxRetryBlocker(item: OutboxRow): string | null {
    if (item.kind === 'message') return MESSAGE_CHANNEL_UNAVAILABLE
    if (item.kind === 'email') {
      if (item.status !== 'failed') return 'OUTBOX_NOT_RETRYABLE'
      return this.delivery().email ? null : EMAIL_TRANSPORT_NOT_CONFIGURED
    }
    if (item.status === 'succeeded') return 'OUTBOX_NOT_RETRYABLE'
    if (item.attempts.length >= RUN_RETRY_LIMIT) return 'RETRY_EXHAUSTED'
    return null
  }

  /**
   * A failed email failed its step and run after the run had moved on. Requeueing restores the
   * state the run had when the email was queued. A run that stopped elsewhere too must be retried
   * as a run instead, so its other steps are not silently skipped.
   */
  private async reopenEmailStep(item: OutboxRow, at: string) {
    const run = item.runId ? await this.repo.getRun(item.workspaceId, item.runId) : null
    if (!run || !item.stepId) return
    const steps = await this.repo.listSteps(run.id)
    const step = steps.find((candidate) => candidate.id === item.stepId)
    if (!step || step.status !== 'failed') return
    const others = steps.filter((candidate) => candidate.id !== step.id)
    if (others.some((candidate) => !['succeeded', 'outbox_pending'].includes(candidate.status)))
      throw new AutomationError(409, 'RUN_RETRY_REQUIRED', { workspaceId: item.workspaceId })
    await this.repo.updateStep({
      ...step,
      status: 'outbox_pending',
      failureReason: null,
      finishedAt: at,
    })
    if (run.status === 'failed' && run.failureReason === step.failureReason)
      await this.repo.updateRun({ ...run, status: 'succeeded', failureReason: null })
  }

  async retryOutbox(workspaceId: string, outboxId: string) {
    return this.repo.lock(workspaceId, async () => {
      await this.enabled(workspaceId, true)
      const item = await this.repo.getOutbox(workspaceId, outboxId)
      if (!item) throw new AutomationError(404, 'OUTBOX_NOT_FOUND', { workspaceId })
      const at = this.at()
      const blocker = this.outboxRetryBlocker(item)
      if (blocker) throw new AutomationError(409, blocker, { workspaceId })
      if (item.kind === 'email') {
        await this.reopenEmailStep(item, at)
        const pending: OutboxRow = {
          ...item,
          status: 'pending',
          attempts: [...item.attempts, { at, outcome: 'requeued', statusCode: null, error: null }],
          updatedAt: at,
        }
        await this.repo.updateOutbox(pending)
        return {
          workspaceId,
          status: 200,
          body: this.outboxDto(pending),
          audits: [
            audit('outbox_recorded', 'outbox', item.id, {
              kind: item.kind,
              status: 'pending',
              delivered: false,
            }),
          ],
          replayed: false,
        }
      }
      let attempt = {
        at,
        outcome: 'failed',
        statusCode: null as number | null,
        error: 'TRANSPORT_ABSENT' as string | null,
      }
      if (this.webhook) {
        const run = item.runId ? await this.repo.getRun(workspaceId, item.runId) : null
        const workflow = run ? await this.repo.getWorkflow(workspaceId, run.workflowId) : null
        const action =
          workflow && run
            ? actionsOf(workflow.definition).find(
                (candidate) => candidate.type === 'webhook' && candidate.url === item.target,
              )
            : null
        const secret = action
          ? (await this.repo.listSecrets(workflow!.id)).find((row) => row.actionId === action.id)
              ?.secret
          : null
        if (!secret || !action || action.type !== 'webhook') {
          attempt = { at, outcome: 'failed', statusCode: null, error: 'SECRET_MISSING' }
        } else {
          const signature = createHmac('sha256', secret).update(item.payload).digest('hex')
          try {
            const response = await this.webhook({
              url: action.url,
              body: item.payload,
              headers: {
                'content-type': 'application/json',
                'x-aera-signature': `sha256=${signature}`,
              },
            })
            const ok = response.status >= 200 && response.status < 300
            attempt = {
              at,
              outcome: ok ? 'succeeded' : 'failed',
              statusCode: response.status,
              error: ok ? null : `HTTP_${response.status}`,
            }
          } catch (error) {
            const code =
              error instanceof Error && error.message === 'SSRF_BLOCKED'
                ? 'SSRF_BLOCKED'
                : 'TRANSPORT_FAILED'
            attempt = { at, outcome: 'failed', statusCode: null, error: code }
          }
        }
      }
      const updated: OutboxRow = {
        ...item,
        status: attempt.outcome === 'succeeded' ? 'succeeded' : 'failed',
        attempts: [...item.attempts, attempt],
        updatedAt: at,
      }
      await this.repo.updateOutbox(updated)
      return {
        workspaceId,
        status: 200,
        body: this.outboxDto(updated),
        audits: [
          audit('webhook_attempted', 'outbox', item.id, {
            status: updated.status,
            error: attempt.error,
            statusCode: attempt.statusCode,
          }),
        ],
        replayed: false,
      }
    })
  }
}

export function pageQuery(input: {
  limit?: number
  offset?: number
  direction?: string
}): PageQuery {
  const limit = input.limit ?? PAGE.limit
  const offset = input.offset ?? 0
  const direction: Direction = input.direction === 'asc' ? 'asc' : 'desc'
  return {
    limit: Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : PAGE.limit,
    offset: Number.isInteger(offset) && offset >= 0 && offset <= 10_000 ? offset : 0,
    direction,
  }
}
