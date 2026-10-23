/**
 * Automation contract (Obsidian: «Aera-Core — Major 5 automation contract»).
 *
 * A workflow reacts to one event type, checks its filters, then walks a small acyclic graph of
 * steps: actions, delays and branches. Every run and step is recorded so an automation is never a
 * black box. Action implementations live outside the domain and register by type.
 */

export const AUTOMATION_ORIGINS = ['user', 'workflow', 'integration', 'system', 'ai'] as const
export type AutomationOrigin = (typeof AUTOMATION_ORIGINS)[number]

export type AutomationScalar = string | number | boolean | null

/** A business event that may start workflows. `data` never carries secrets. */
export type AutomationEvent = {
  id: string
  workspaceId: string
  type: string
  subject: { type: string; id: string }
  occurredAt: string
  actorId: string
  origin: AutomationOrigin
  /** Shared by every event and audit entry caused by one user action or one run. */
  correlationId: string
  /** Set when a workflow run caused the event; a workflow never re-enters itself. */
  causedByWorkflowId?: string
  causedByRunId?: string
  /** How many workflow hops led here (0 for a human or integration event). */
  depth?: number
  data: Record<string, AutomationScalar>
}

export type AutomationFieldType = 'string' | 'number' | 'boolean' | 'enum' | 'datetime'

export type AutomationField = {
  key: string
  type: AutomationFieldType
  options?: readonly string[]
}

export type AutomationTrigger = {
  type: string
  subjectType: string
  fields: readonly AutomationField[]
}

const LEAD_STATUSES = ['new', 'accepted', 'rejected', 'spam'] as const
const LEAD_SOURCES = ['form', 'manual', 'integration', 'api'] as const
const LEAD_FIELDS: readonly AutomationField[] = [
  { key: 'status', type: 'enum', options: LEAD_STATUSES },
  { key: 'source', type: 'enum', options: LEAD_SOURCES },
  { key: 'sourceRef', type: 'string' },
  { key: 'sourceLabel', type: 'string' },
  { key: 'assigneeId', type: 'string' },
  { key: 'hasEmail', type: 'boolean' },
  { key: 'hasPhone', type: 'boolean' },
  { key: 'hasCompany', type: 'boolean' },
  { key: 'isDuplicate', type: 'boolean' },
]

/**
 * Every event type a workflow can start from. Other modules add their own rows here (tickets,
 * surveys, deals); the engine itself does not change.
 */
export const AUTOMATION_TRIGGERS: readonly AutomationTrigger[] = [
  { type: 'lead.created', subjectType: 'lead', fields: LEAD_FIELDS },
  {
    type: 'lead.status_changed',
    subjectType: 'lead',
    fields: [...LEAD_FIELDS, { key: 'previousStatus', type: 'enum', options: LEAD_STATUSES }],
  },
  {
    type: 'lead.assigned',
    subjectType: 'lead',
    fields: [...LEAD_FIELDS, { key: 'previousAssigneeId', type: 'string' }],
  },
  {
    type: 'form.submitted',
    subjectType: 'lead',
    fields: [...LEAD_FIELDS, { key: 'formId', type: 'string' }],
  },
]

export function automationTrigger(type: string): AutomationTrigger | undefined {
  return AUTOMATION_TRIGGERS.find((trigger) => trigger.type === type)
}

export const CONDITION_OPERATORS = [
  'eq',
  'neq',
  'in',
  'not_in',
  'contains',
  'exists',
  'not_exists',
  'gt',
  'lt',
] as const
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number]

export type Condition = {
  field: string
  op: ConditionOperator
  value?: AutomationScalar | readonly AutomationScalar[]
}

export type WorkflowAction = { type: string; config: Record<string, unknown> }

export type WorkflowBranch = { conditions: readonly Condition[]; next: string | null }

export type WorkingWindow = {
  /** ISO weekdays, 1 = Monday … 7 = Sunday. */
  days: readonly number[]
  /** Local wall-clock time, `HH:MM`. */
  from: string
  to: string
  timezone: string
}

export type WorkflowStep =
  | { id: string; kind: 'action'; action: WorkflowAction; next: string | null }
  | {
      id: string
      kind: 'delay'
      delay: { seconds: number }
      window?: WorkingWindow
      next: string | null
    }
  | {
      id: string
      kind: 'branch'
      branches: readonly WorkflowBranch[]
      otherwise: string | null
    }

export type WorkflowDefinition = {
  trigger: { type: string; filters: readonly Condition[] }
  entryStepId: string | null
  steps: readonly WorkflowStep[]
}

export const WORKFLOW_RUN_STATUSES = [
  'running',
  'waiting',
  'succeeded',
  'failed',
  'cancelled',
] as const
export type WorkflowRunStatus = (typeof WORKFLOW_RUN_STATUSES)[number]

export const WORKFLOW_STEP_STATUSES = ['succeeded', 'failed', 'skipped', 'waiting'] as const
export type WorkflowStepStatus = (typeof WORKFLOW_STEP_STATUSES)[number]

export const WORKFLOW_LIMITS = {
  steps: 50,
  conditions: 20,
  branches: 10,
  maxDelaySeconds: 90 * 24 * 60 * 60,
  maxDepth: 5,
  maxAttempts: 3,
} as const

/** Backoff before attempt 2, 3 (seconds). */
export const WORKFLOW_RETRY_BACKOFF_SECONDS = [60, 300, 1800] as const

export type WorkflowValidationIssue = { path: string; code: string }

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const ID = /^[a-z0-9_-]{1,40}$/i

function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

function validateConditions(
  conditions: readonly Condition[],
  fields: readonly AutomationField[] | undefined,
  path: string,
  issues: WorkflowValidationIssue[],
) {
  if (!Array.isArray(conditions)) {
    issues.push({ path, code: 'INVALID' })
    return
  }
  if (conditions.length > WORKFLOW_LIMITS.conditions) issues.push({ path, code: 'TOO_MANY' })
  conditions.forEach((condition, index) => {
    const at = `${path}[${index}]`
    if (!condition || typeof condition !== 'object')
      return issues.push({ path: at, code: 'INVALID' })
    if (!CONDITION_OPERATORS.includes(condition.op))
      issues.push({ path: `${at}.op`, code: 'INVALID' })
    const field = fields?.find((item) => item.key === condition.field)
    if (fields && !field) issues.push({ path: `${at}.field`, code: 'UNKNOWN_FIELD' })
    const needsValue = condition.op !== 'exists' && condition.op !== 'not_exists'
    const list = condition.op === 'in' || condition.op === 'not_in'
    if (needsValue && condition.value === undefined)
      issues.push({ path: `${at}.value`, code: 'REQUIRED' })
    if (needsValue && list !== Array.isArray(condition.value))
      issues.push({ path: `${at}.value`, code: 'INVALID' })
    if (field?.type === 'enum' && field.options && needsValue) {
      const values: readonly unknown[] = Array.isArray(condition.value)
        ? condition.value
        : [condition.value]
      if (values.some((value) => !field.options!.includes(String(value))))
        issues.push({ path: `${at}.value`, code: 'UNKNOWN_OPTION' })
    }
  })
}

/**
 * Structural checks: known trigger, unique ids, every `next` points to a step, no cycles, limits.
 * Action configs are checked by their handlers (`actionTypes` lists the registered ones).
 */
export function validateWorkflowDefinition(
  definition: WorkflowDefinition,
  actionTypes: ReadonlySet<string>,
): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = []
  const trigger = automationTrigger(definition.trigger?.type)
  if (!trigger) issues.push({ path: 'trigger.type', code: 'UNKNOWN_TRIGGER' })
  validateConditions(definition.trigger?.filters ?? [], trigger?.fields, 'trigger.filters', issues)
  const steps = Array.isArray(definition.steps) ? definition.steps : []
  if (!Array.isArray(definition.steps)) issues.push({ path: 'steps', code: 'INVALID' })
  if (steps.length > WORKFLOW_LIMITS.steps) issues.push({ path: 'steps', code: 'TOO_MANY' })
  const ids = new Map<string, WorkflowStep>()
  steps.forEach((step, index) => {
    if (!step || typeof step !== 'object' || typeof step.id !== 'string' || !ID.test(step.id))
      return issues.push({ path: `steps[${index}].id`, code: 'INVALID' })
    if (ids.has(step.id)) issues.push({ path: `steps[${index}].id`, code: 'DUPLICATE' })
    ids.set(step.id, step)
  })
  const target = (value: unknown, path: string) => {
    if (value === null) return
    if (typeof value !== 'string' || !ids.has(value)) issues.push({ path, code: 'UNKNOWN_STEP' })
  }
  if (definition.entryStepId !== null) target(definition.entryStepId, 'entryStepId')
  steps.forEach((step, index) => {
    const at = `steps[${index}]`
    if (!step || typeof step !== 'object') return
    if (step.kind === 'action') {
      if (!step.action || typeof step.action.type !== 'string')
        issues.push({ path: `${at}.action.type`, code: 'REQUIRED' })
      else if (!actionTypes.has(step.action.type))
        issues.push({ path: `${at}.action.type`, code: 'UNKNOWN_ACTION' })
      if (!step.action?.config || typeof step.action.config !== 'object')
        issues.push({ path: `${at}.action.config`, code: 'INVALID' })
      target(step.next, `${at}.next`)
    } else if (step.kind === 'delay') {
      const seconds = step.delay?.seconds
      if (
        typeof seconds !== 'number' ||
        !Number.isInteger(seconds) ||
        seconds < 0 ||
        seconds > WORKFLOW_LIMITS.maxDelaySeconds
      )
        issues.push({ path: `${at}.delay.seconds`, code: 'INVALID' })
      if (step.window) {
        const window = step.window
        const days: readonly number[] = window.days
        if (
          !Array.isArray(window.days) ||
          !window.days.length ||
          days.some((day) => !Number.isInteger(day) || day < 1 || day > 7)
        )
          issues.push({ path: `${at}.window.days`, code: 'INVALID' })
        if (!TIME.test(window.from) || !TIME.test(window.to) || window.from >= window.to)
          issues.push({ path: `${at}.window`, code: 'INVALID' })
        if (typeof window.timezone !== 'string' || !validTimezone(window.timezone))
          issues.push({ path: `${at}.window.timezone`, code: 'INVALID' })
      }
      target(step.next, `${at}.next`)
    } else if (step.kind === 'branch') {
      if (
        !Array.isArray(step.branches) ||
        !step.branches.length ||
        step.branches.length > WORKFLOW_LIMITS.branches
      )
        issues.push({ path: `${at}.branches`, code: 'INVALID' })
      else
        step.branches.forEach((branch: WorkflowBranch, branchIndex: number) => {
          validateConditions(
            branch.conditions,
            trigger?.fields,
            `${at}.branches[${branchIndex}].conditions`,
            issues,
          )
          target(branch.next, `${at}.branches[${branchIndex}].next`)
        })
      target(step.otherwise, `${at}.otherwise`)
    } else {
      issues.push({ path: `${at}.kind`, code: 'INVALID' })
    }
  })
  if (!issues.length && hasCycle(steps)) issues.push({ path: 'steps', code: 'CYCLE' })
  return issues
}

export function stepTargets(step: WorkflowStep): (string | null)[] {
  if (step.kind === 'branch') return [...step.branches.map((branch) => branch.next), step.otherwise]
  return [step.next]
}

function hasCycle(steps: readonly WorkflowStep[]): boolean {
  const byId = new Map(steps.map((step) => [step.id, step]))
  const state = new Map<string, 'active' | 'done'>()
  const visit = (id: string): boolean => {
    if (state.get(id) === 'active') return true
    if (state.get(id) === 'done') return false
    state.set(id, 'active')
    const step = byId.get(id)
    for (const next of step ? stepTargets(step) : []) if (next !== null && visit(next)) return true
    state.set(id, 'done')
    return false
  }
  return steps.some((step) => visit(step.id))
}

/** True when every condition holds (an empty list holds). Missing fields are `null`. */
export function evaluateConditions(
  conditions: readonly Condition[],
  data: Readonly<Record<string, AutomationScalar>>,
): boolean {
  return conditions.every((condition) => evaluateCondition(condition, data))
}

export function evaluateCondition(
  condition: Condition,
  data: Readonly<Record<string, AutomationScalar>>,
): boolean {
  const actual = data[condition.field] ?? null
  const expected = condition.value
  switch (condition.op) {
    case 'exists':
      return actual !== null && actual !== ''
    case 'not_exists':
      return actual === null || actual === ''
    case 'eq':
      return actual === expected
    case 'neq':
      return actual !== expected
    case 'in':
      return Array.isArray(expected) && expected.includes(actual)
    case 'not_in':
      return Array.isArray(expected) && !expected.includes(actual)
    case 'contains':
      return (
        typeof actual === 'string' &&
        typeof expected === 'string' &&
        actual.toLocaleLowerCase('ru').includes(expected.toLocaleLowerCase('ru'))
      )
    case 'gt':
      return typeof actual === 'number' && typeof expected === 'number' && actual > expected
    case 'lt':
      return typeof actual === 'number' && typeof expected === 'number' && actual < expected
  }
}

function zonedParts(date: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? ''
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday')) + 1
  return { weekday, time: `${get('hour')}:${get('minute')}` }
}

/**
 * The first whole minute at or after `from` that falls inside the working window. Walks in
 * minute steps for up to 8 days: exact across DST changes and cheap for one scheduling call.
 */
export function nextWindowStart(from: Date, window: WorkingWindow): Date {
  const start = Math.ceil(from.getTime() / 60_000) * 60_000
  for (let minute = 0; minute <= 8 * 24 * 60; minute += 1) {
    const at = new Date(start + minute * 60_000)
    const { weekday, time } = zonedParts(at, window.timezone)
    if (window.days.includes(weekday) && time >= window.from && time < window.to) return at
  }
  return new Date(start)
}
