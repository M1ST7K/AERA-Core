/** Workflow, lead inbox and form contracts. Pure validation and planning: no I/O. */

export const AUTOMATION_TRIGGERS = [
  'record_created',
  'record_updated',
  'stage_changed',
  'inbound_received',
  'form_submitted',
  'lead_created',
  'lead_accepted',
  'manual',
  'time_delayed',
  'recurring',
] as const
export type AutomationTrigger = (typeof AUTOMATION_TRIGGERS)[number]

export const LEAD_SOURCE_TYPES = ['form', 'email', 'telephony', 'chat', 'manual'] as const
export type LeadSourceType = (typeof LEAD_SOURCE_TYPES)[number]

/** Channels this release actually ingests. The others stay typed so they can attach later. */
export const INGESTED_LEAD_SOURCES = ['form', 'manual'] as const

export const LEAD_STATUSES = ['new', 'accepted', 'rejected', 'assigned'] as const
export type LeadStatus = (typeof LEAD_STATUSES)[number]

export const CONDITION_OPS = [
  'eq',
  'neq',
  'gt',
  'lt',
  'gte',
  'lte',
  'contains',
  'is_empty',
  'in',
] as const
export type ConditionOp = (typeof CONDITION_OPS)[number]

export const AUTOMATION_ORIGINS = ['user', 'workflow', 'integration', 'system', 'ai'] as const
export type AutomationOrigin = (typeof AUTOMATION_ORIGINS)[number]

export const FORM_FIELD_TYPES = ['text', 'email', 'phone', 'textarea', 'select'] as const
export type FormFieldType = (typeof FORM_FIELD_TYPES)[number]

export const RECORD_TARGETS = ['lead', 'contact', 'company', 'deal'] as const
export type RecordTarget = (typeof RECORD_TARGETS)[number]

const ID = /^[A-Za-z0-9_-]{1,64}$/
const FIELD = /^[a-zA-Z][a-zA-Z0-9_.]{0,63}$/
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const CURRENCY = /^[A-Z]{3}$/

export type Condition = {
  field: string
  op: ConditionOp
  value?: string | number | boolean | string[]
}

export type TimeWindow = {
  days: number[]
  start: string
  end: string
  timeZone: string
}

export type DelayAction =
  | { id: string; type: 'delay'; mode: 'for'; minutes: number }
  | { id: string; type: 'delay'; mode: 'until'; until: string }
  | { id: string; type: 'delay'; mode: 'window'; window: TimeWindow }

export type WorkflowAction =
  | DelayAction
  | { id: string; type: 'create_task'; title: string; assigneeId?: string }
  | { id: string; type: 'webhook'; url: string }
  | { id: string; type: 'send_email'; subject: string; body: string }
  | { id: string; type: 'send_message'; body: string }
  | { id: string; type: 'update_lead_field'; field: string; value: string }
  | { id: string; type: 'tag_lead'; tag: string }
  | { id: string; type: 'set_lead_stage'; stage: string }
  | { id: string; type: 'assign_lead'; assigneeId: string }
  | { id: string; type: 'delete_lead' }
  | { id: string; type: 'update_deal'; field: string; value: string }
  | { id: string; type: 'change_deal_stage'; stage: string }
  | {
      id: string
      type: 'edit_record_field'
      record: RecordTarget
      field: string
      value: string
    }
  | { id: string; type: 'edit_tags'; record: RecordTarget; tag: string }
  | { id: string; type: 'change_owner'; record: RecordTarget; ownerId: string }
  | { id: string; type: 'change_amount'; amountMinor: number; currency: string }
  | { id: string; type: 'complete_task'; taskId: string }
  /** Gives the deal to the next of these members in turn, the way Kommo and Bitrix24 spread leads. */
  | { id: string; type: 'assign_round_robin'; memberIds: string[] }

export type WorkflowBranch = { id: string; conditions: Condition[]; actions: WorkflowAction[] }

export type WorkflowDefinition = {
  version: 1
  trigger: {
    type: AutomationTrigger
    formId?: string
    everyMinutes?: number
    /** `stage_changed` only: run when a deal enters this stage; any stage when absent. */
    stageId?: string
  }
  window?: TimeWindow
  conditions: Condition[]
  branches: WorkflowBranch[]
  elseActions: WorkflowAction[]
}

export type FormField = {
  key: string
  label: string
  type: FormFieldType
  required: boolean
  options?: string[]
}

export type FormLayoutItem = { key: string; width: 'full' | 'half' }

export type FormDefinition = {
  name: string
  fields: FormField[]
  layout: FormLayoutItem[]
  /** What the owner asked to create. Only a lead row is persisted in this release. */
  requestedMap: 'lead' | 'contact' | 'company' | 'deal'
  workflowId?: string
}

export type SubjectValue = string | number | boolean | null | string[]
export type Subject = Record<string, SubjectValue>

export type PlannedEffect = 'execute' | 'wait' | 'outbox_pending' | 'blocked' | 'unsupported'

export type PlannedStep = {
  position: number
  actionId: string
  type: string
  branchId: string | null
  effect: PlannedEffect
  reason: string | null
}

export type WorkflowPlan = {
  outsideWindow: boolean
  resumeAt: string | null
  matched: boolean
  branchId: string | null
  steps: PlannedStep[]
}

type ParseOk<T> = { ok: true; value: T }
type ParseFail = { ok: false; fields: Record<string, string> }

function fail(fields: Record<string, string>): ParseFail {
  return { ok: false, fields }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > max) return null
  return trimmed
}

function isOp(value: string): value is ConditionOp {
  return (CONDITION_OPS as readonly string[]).includes(value)
}

export function isPublicHttpsUrl(raw: string): boolean {
  const match = /^https:\/\/([^/?#]+)([^#]*)$/.exec(raw)
  if (!match) return false
  const authority = match[1] ?? ''
  if (authority.includes('@') || authority.endsWith(':0')) return false
  const hostPort = authority.startsWith('[') ? authority : (authority.split(':')[0] ?? '')
  const host = hostPort
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local'))
    return false
  if (host.endsWith('.internal') || host === 'metadata.google.internal' || host === '0.0.0.0')
    return false
  if (host === '::1' || host === '[::1]') return false
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4) {
    const parts = ipv4.slice(1).map((part) => Number(part))
    if (parts.some((part) => part > 255)) return false
    const [a, b] = parts
    if (a === undefined || b === undefined) return false
    if (a === 10 || a === 127 || a === 0) return false
    if (a === 169 && b === 254) return false
    if (a === 172 && b >= 16 && b <= 31) return false
    if (a === 192 && b === 168) return false
    if (a === 100 && b >= 64 && b <= 127) return false
  }
  return true
}

function parseWindow(
  value: unknown,
  prefix: string,
  fields: Record<string, string>,
): TimeWindow | null {
  if (!isRecord(value)) {
    fields[prefix] = 'INVALID'
    return null
  }
  const days = Array.isArray(value['days']) ? value['days'] : null
  const start = text(value['start'], 5)
  const end = text(value['end'], 5)
  const timeZone = text(value['timeZone'], 64)
  if (
    !days ||
    days.length === 0 ||
    days.length > 7 ||
    days.some((day) => typeof day !== 'number' || day < 0 || day > 6 || !Number.isInteger(day))
  )
    fields[`${prefix}.days`] = 'INVALID'
  if (!start || !HHMM.test(start)) fields[`${prefix}.start`] = 'INVALID'
  if (!end || !HHMM.test(end) || (start && end <= start)) fields[`${prefix}.end`] = 'INVALID'
  if (!timeZone || !isTimeZone(timeZone)) fields[`${prefix}.timeZone`] = 'INVALID'
  if (!days || !start || !end || !timeZone) return null
  const unique = [...new Set(days as number[])]
  return { days: unique, start, end, timeZone }
}

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return true
  } catch {
    return false
  }
}

function parseCondition(
  value: unknown,
  prefix: string,
  fields: Record<string, string>,
): Condition | null {
  if (!isRecord(value)) {
    fields[prefix] = 'INVALID'
    return null
  }
  const field = text(value['field'], 64)
  const op = text(value['op'], 16)
  if (!field || !FIELD.test(field)) fields[`${prefix}.field`] = 'INVALID'
  if (!op || !isOp(op)) fields[`${prefix}.op`] = 'INVALID'
  if (!field || !op || !isOp(op)) return null
  if (op === 'is_empty') return { field, op }
  const raw = value['value']
  if (op === 'in') {
    if (
      !Array.isArray(raw) ||
      raw.length === 0 ||
      raw.length > 20 ||
      raw.some((item) => typeof item !== 'string' || item.length > 120)
    ) {
      fields[`${prefix}.value`] = 'INVALID'
      return null
    }
    return { field, op, value: raw }
  }
  if (typeof raw === 'string') {
    if (raw.length > 500) {
      fields[`${prefix}.value`] = 'INVALID'
      return null
    }
    return { field, op, value: raw }
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return { field, op, value: raw }
  if (typeof raw === 'boolean') return { field, op, value: raw }
  fields[`${prefix}.value`] = 'INVALID'
  return null
}

function parseConditions(
  value: unknown,
  prefix: string,
  fields: Record<string, string>,
): Condition[] {
  if (!Array.isArray(value) || value.length > 16) {
    fields[prefix] = 'INVALID'
    return []
  }
  const conditions: Condition[] = []
  value.forEach((item, index) => {
    const parsed = parseCondition(item, `${prefix}.${index}`, fields)
    if (parsed) conditions.push(parsed)
  })
  return conditions
}

function actionId(
  value: unknown,
  prefix: string,
  fields: Record<string, string>,
  seen: Set<string>,
): string | null {
  const id = text(value, 64)
  if (!id || !ID.test(id) || seen.has(id)) {
    fields[`${prefix}.id`] = 'INVALID'
    return null
  }
  seen.add(id)
  return id
}

function parseAction(
  value: unknown,
  prefix: string,
  fields: Record<string, string>,
  seen: Set<string>,
): WorkflowAction | null {
  if (!isRecord(value) || 'script' in value || 'code' in value || 'secret' in value) {
    fields[prefix] = 'INVALID'
    return null
  }
  const id = actionId(value['id'], prefix, fields, seen)
  const type = text(value['type'], 40)
  if (!id || !type) return null
  if (type === 'delay') {
    const mode = text(value['mode'], 16)
    if (mode === 'for') {
      const minutes = value['minutes']
      if (
        typeof minutes !== 'number' ||
        !Number.isInteger(minutes) ||
        minutes < 1 ||
        minutes > 43_200
      ) {
        fields[`${prefix}.minutes`] = 'INVALID'
        return null
      }
      return { id, type, mode, minutes }
    }
    if (mode === 'until') {
      const until = text(value['until'], 40)
      if (!until || Number.isNaN(Date.parse(until))) {
        fields[`${prefix}.until`] = 'INVALID'
        return null
      }
      return { id, type, mode, until: new Date(until).toISOString() }
    }
    if (mode === 'window') {
      const window = parseWindow(value['window'], `${prefix}.window`, fields)
      return window ? { id, type, mode, window } : null
    }
    fields[`${prefix}.mode`] = 'INVALID'
    return null
  }
  if (type === 'create_task') {
    const title = text(value['title'], 200)
    if (!title) {
      fields[`${prefix}.title`] = 'REQUIRED'
      return null
    }
    const assignee = text(value['assigneeId'], 80)
    return assignee ? { id, type, title, assigneeId: assignee } : { id, type, title }
  }
  if (type === 'webhook') {
    const url = text(value['url'], 500)
    if (!url || !isPublicHttpsUrl(url)) {
      fields[`${prefix}.url`] = 'INVALID'
      return null
    }
    return { id, type, url }
  }
  if (type === 'send_email') {
    const subject = text(value['subject'], 200)
    const body = text(value['body'], 8000)
    if (!subject) fields[`${prefix}.subject`] = 'REQUIRED'
    if (!body) fields[`${prefix}.body`] = 'REQUIRED'
    if (!subject || !body) return null
    return { id, type, subject, body }
  }
  if (type === 'send_message') {
    const body = text(value['body'], 2000)
    if (!body) {
      fields[`${prefix}.body`] = 'REQUIRED'
      return null
    }
    return { id, type, body }
  }
  if (type === 'update_lead_field' || type === 'update_deal') {
    const field = text(value['field'], 64)
    const fieldValue = text(value['value'], 500)
    if (!field || !FIELD.test(field) || fieldValue === null) {
      fields[prefix] = 'INVALID'
      return null
    }
    return type === 'update_lead_field'
      ? { id, type, field, value: fieldValue }
      : { id, type, field, value: fieldValue }
  }
  if (type === 'tag_lead') {
    const tag = text(value['tag'], 64)
    if (!tag) {
      fields[`${prefix}.tag`] = 'REQUIRED'
      return null
    }
    return { id, type, tag }
  }
  if (type === 'set_lead_stage' || type === 'change_deal_stage') {
    const stage = text(value['stage'], 64)
    if (!stage) {
      fields[`${prefix}.stage`] = 'REQUIRED'
      return null
    }
    return type === 'set_lead_stage' ? { id, type, stage } : { id, type, stage }
  }
  if (type === 'assign_lead') {
    const assigneeId = text(value['assigneeId'], 80)
    if (!assigneeId) {
      fields[`${prefix}.assigneeId`] = 'REQUIRED'
      return null
    }
    return { id, type, assigneeId }
  }
  if (type === 'delete_lead') return { id, type }
  if (type === 'edit_record_field') {
    const record = text(value['record'], 16)
    const field = text(value['field'], 64)
    const fieldValue = text(value['value'], 500)
    if (
      !record ||
      !RECORD_TARGETS.includes(record as RecordTarget) ||
      !field ||
      !FIELD.test(field) ||
      fieldValue === null
    ) {
      fields[prefix] = 'INVALID'
      return null
    }
    return { id, type, record: record as RecordTarget, field, value: fieldValue }
  }
  if (type === 'edit_tags') {
    const record = text(value['record'], 16)
    const tag = text(value['tag'], 64)
    if (!record || !RECORD_TARGETS.includes(record as RecordTarget) || !tag) {
      fields[prefix] = 'INVALID'
      return null
    }
    return { id, type, record: record as RecordTarget, tag }
  }
  if (type === 'change_owner') {
    const record = text(value['record'], 16)
    const ownerId = text(value['ownerId'], 80)
    if (!record || !RECORD_TARGETS.includes(record as RecordTarget) || !ownerId) {
      fields[prefix] = 'INVALID'
      return null
    }
    return { id, type, record: record as RecordTarget, ownerId }
  }
  if (type === 'change_amount') {
    const amountMinor = value['amountMinor']
    const currency = text(value['currency'], 3)
    if (
      typeof amountMinor !== 'number' ||
      !Number.isInteger(amountMinor) ||
      amountMinor < 0 ||
      !currency ||
      !CURRENCY.test(currency)
    ) {
      fields[prefix] = 'INVALID'
      return null
    }
    return { id, type, amountMinor, currency }
  }
  if (type === 'assign_round_robin') {
    const raw = value['memberIds']
    const memberIds = Array.isArray(raw)
      ? raw.filter((item): item is string => typeof item === 'string' && ID.test(item))
      : []
    if (
      !Array.isArray(raw) ||
      memberIds.length === 0 ||
      memberIds.length !== raw.length ||
      memberIds.length > 50 ||
      new Set(memberIds).size !== memberIds.length
    ) {
      fields[`${prefix}.memberIds`] = 'INVALID'
      return null
    }
    return { id, type, memberIds }
  }
  if (type === 'complete_task') {
    const taskId = text(value['taskId'], 80)
    if (!taskId) {
      fields[`${prefix}.taskId`] = 'REQUIRED'
      return null
    }
    return { id, type, taskId }
  }
  fields[`${prefix}.type`] = 'INVALID'
  return null
}

function parseActions(
  value: unknown,
  prefix: string,
  fields: Record<string, string>,
  seen: Set<string>,
): WorkflowAction[] {
  if (!Array.isArray(value) || value.length > 32) {
    fields[prefix] = 'INVALID'
    return []
  }
  const actions: WorkflowAction[] = []
  value.forEach((item, index) => {
    const parsed = parseAction(item, `${prefix}.${index}`, fields, seen)
    if (parsed) actions.push(parsed)
  })
  return actions
}

export function parseWorkflowDefinition(input: unknown): ParseOk<WorkflowDefinition> | ParseFail {
  if (!isRecord(input) || input['version'] !== 1) return fail({ definition: 'INVALID' })
  const fields: Record<string, string> = {}
  const trigger = isRecord(input['trigger']) ? input['trigger'] : null
  const triggerType = trigger ? text(trigger['type'], 40) : null
  if (!triggerType || !AUTOMATION_TRIGGERS.includes(triggerType as AutomationTrigger))
    fields['trigger.type'] = 'INVALID'
  let formId: string | undefined
  let everyMinutes: number | undefined
  let stageId: string | undefined
  if (trigger) {
    if (
      trigger['stageId'] !== undefined &&
      trigger['stageId'] !== null &&
      trigger['stageId'] !== ''
    ) {
      const parsed = text(trigger['stageId'], 80)
      if (!parsed || !ID.test(parsed) || triggerType !== 'stage_changed')
        fields['trigger.stageId'] = 'INVALID'
      else stageId = parsed
    }
    if (trigger['formId'] !== undefined) {
      const parsed = text(trigger['formId'], 80)
      if (!parsed) fields['trigger.formId'] = 'INVALID'
      else formId = parsed
    }
    if (triggerType === 'recurring') {
      const minutes = trigger['everyMinutes']
      if (
        typeof minutes !== 'number' ||
        !Number.isInteger(minutes) ||
        minutes < 5 ||
        minutes > 43_200
      )
        fields['trigger.everyMinutes'] = 'INVALID'
      else everyMinutes = minutes
    }
  }
  const window =
    input['window'] === undefined ? undefined : parseWindow(input['window'], 'window', fields)
  const conditions = parseConditions(input['conditions'] ?? [], 'conditions', fields)
  const seen = new Set<string>()
  const branchesInput = input['branches']
  const branches: WorkflowBranch[] = []
  if (branchesInput !== undefined) {
    if (!Array.isArray(branchesInput) || branchesInput.length > 8) fields['branches'] = 'INVALID'
    else {
      branchesInput.forEach((item, index) => {
        if (!isRecord(item)) {
          fields[`branches.${index}`] = 'INVALID'
          return
        }
        const id = text(item['id'], 64)
        if (!id || !ID.test(id)) fields[`branches.${index}.id`] = 'INVALID'
        const branchConditions = parseConditions(
          item['conditions'],
          `branches.${index}.conditions`,
          fields,
        )
        const actions = parseActions(item['actions'], `branches.${index}.actions`, fields, seen)
        if (id && ID.test(id)) branches.push({ id, conditions: branchConditions, actions })
      })
    }
  }
  const elseActions = parseActions(input['elseActions'] ?? [], 'elseActions', fields, seen)
  if (Object.keys(fields).length > 0) return fail(fields)
  if (!triggerType || !AUTOMATION_TRIGGERS.includes(triggerType as AutomationTrigger))
    return fail({ 'trigger.type': 'INVALID' })
  return {
    ok: true,
    value: {
      version: 1,
      trigger: {
        type: triggerType as AutomationTrigger,
        ...(formId ? { formId } : {}),
        ...(everyMinutes !== undefined ? { everyMinutes } : {}),
        ...(stageId ? { stageId } : {}),
      },
      ...(window ? { window } : {}),
      conditions,
      branches,
      elseActions,
    },
  }
}

export function parseFormDefinition(input: unknown): ParseOk<FormDefinition> | ParseFail {
  if (!isRecord(input)) return fail({ form: 'INVALID' })
  const fields: Record<string, string> = {}
  const name = text(input['name'], 120)
  if (!name) fields['name'] = 'REQUIRED'
  const requested = text(input['requestedMap'], 16) ?? 'lead'
  if (!['lead', 'contact', 'company', 'deal'].includes(requested))
    fields['requestedMap'] = 'INVALID'
  let workflowId: string | undefined
  if (input['workflowId'] !== undefined && input['workflowId'] !== null) {
    const parsed = text(input['workflowId'], 80)
    if (!parsed) fields['workflowId'] = 'INVALID'
    else workflowId = parsed
  }
  const rawFields = input['fields']
  const formFields: FormField[] = []
  if (!Array.isArray(rawFields) || rawFields.length === 0 || rawFields.length > 30)
    fields['fields'] = 'INVALID'
  else {
    const keys = new Set<string>()
    rawFields.forEach((item, index) => {
      if (!isRecord(item)) {
        fields[`fields.${index}`] = 'INVALID'
        return
      }
      const key = text(item['key'], 64)
      const label = text(item['label'], 120)
      const type = text(item['type'], 16)
      if (!key || !FIELD.test(key) || keys.has(key)) fields[`fields.${index}.key`] = 'INVALID'
      if (!label) fields[`fields.${index}.label`] = 'REQUIRED'
      if (!type || !FORM_FIELD_TYPES.includes(type as FormFieldType))
        fields[`fields.${index}.type`] = 'INVALID'
      if (typeof item['required'] !== 'boolean') fields[`fields.${index}.required`] = 'INVALID'
      let options: string[] | undefined
      if (type === 'select') {
        const raw = item['options']
        if (
          !Array.isArray(raw) ||
          raw.length === 0 ||
          raw.length > 20 ||
          raw.some(
            (option) =>
              typeof option !== 'string' || option.trim().length === 0 || option.length > 80,
          )
        )
          fields[`fields.${index}.options`] = 'INVALID'
        else options = raw.map((option) => option.trim())
      }
      if (
        key &&
        FIELD.test(key) &&
        label &&
        type &&
        FORM_FIELD_TYPES.includes(type as FormFieldType) &&
        typeof item['required'] === 'boolean'
      ) {
        keys.add(key)
        formFields.push({
          key,
          label,
          type: type as FormFieldType,
          required: item['required'],
          ...(options ? { options } : {}),
        })
      }
    })
  }
  const layoutInput = input['layout']
  const layout: FormLayoutItem[] = []
  if (layoutInput !== undefined) {
    if (!Array.isArray(layoutInput) || layoutInput.length > 30) fields['layout'] = 'INVALID'
    else {
      layoutInput.forEach((item, index) => {
        if (!isRecord(item)) {
          fields[`layout.${index}`] = 'INVALID'
          return
        }
        const key = text(item['key'], 64)
        const width = item['width']
        if (!key || !formFields.some((field) => field.key === key))
          fields[`layout.${index}.key`] = 'INVALID'
        if (width !== 'full' && width !== 'half') fields[`layout.${index}.width`] = 'INVALID'
        if (key && (width === 'full' || width === 'half')) layout.push({ key, width })
      })
    }
  }
  if (Object.keys(fields).length > 0 || !name) return fail(fields)
  const layoutKeys = new Set(layout.map((item) => item.key))
  for (const field of formFields) {
    if (!layoutKeys.has(field.key)) layout.push({ key: field.key, width: 'full' })
  }
  return {
    ok: true,
    value: {
      name,
      fields: formFields,
      layout,
      requestedMap: requested as FormDefinition['requestedMap'],
      ...(workflowId ? { workflowId } : {}),
    },
  }
}

export function validateSubmission(
  definition: FormDefinition,
  input: unknown,
):
  ParseOk<{ values: Record<string, string>; consent: true; attribution: Attribution }> | ParseFail {
  if (!isRecord(input)) return fail({ body: 'INVALID' })
  const fields: Record<string, string> = {}
  if (input['consent'] !== true) fields['consent'] = 'REQUIRED'
  const rawValues = isRecord(input['values']) ? input['values'] : null
  if (!rawValues) fields['values'] = 'INVALID'
  const values: Record<string, string> = {}
  if (rawValues) {
    for (const field of definition.fields) {
      const raw = rawValues[field.key]
      if (raw === undefined || raw === null || raw === '') {
        if (field.required) fields[`values.${field.key}`] = 'REQUIRED'
        continue
      }
      if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > 2000) {
        fields[`values.${field.key}`] = 'INVALID'
        continue
      }
      const trimmed = raw.trim()
      if (field.type === 'email' && !EMAIL.test(trimmed)) fields[`values.${field.key}`] = 'INVALID'
      if (field.type === 'phone' && trimmed.replace(/\D/g, '').length < 7)
        fields[`values.${field.key}`] = 'INVALID'
      if (field.type === 'select' && field.options && !field.options.includes(trimmed))
        fields[`values.${field.key}`] = 'INVALID'
      if (!fields[`values.${field.key}`]) values[field.key] = trimmed
    }
  }
  if (Object.keys(fields).length > 0) return fail(fields)
  return {
    ok: true,
    value: { values, consent: true, attribution: parseAttribution(input['attribution']) },
  }
}

export type Attribution = {
  source: string | null
  medium: string | null
  campaign: string | null
  referrer: string | null
}

export function parseAttribution(input: unknown): Attribution {
  const record = isRecord(input) ? input : {}
  const pick = (key: string) => {
    const value = text(record[key], 200)
    return value
  }
  return {
    source: pick('source'),
    medium: pick('medium'),
    campaign: pick('campaign'),
    referrer: pick('referrer'),
  }
}

export function leadDedupKey(
  sourceType: string,
  contact: { email?: string | null; phone?: string | null },
  explicit?: string | null,
): string | null {
  const provided = explicit?.trim().toLowerCase()
  if (provided) return `${sourceType}:key:${provided.slice(0, 200)}`
  const email = contact.email?.trim().toLowerCase()
  if (email) return `${sourceType}:email:${email}`
  const phone = contact.phone?.replace(/\D/g, '')
  if (phone && phone.length >= 7) return `${sourceType}:phone:${phone}`
  return null
}

function compare(
  op: ConditionOp,
  left: SubjectValue | undefined,
  right: Condition['value'],
): boolean {
  if (op === 'is_empty')
    return (
      left === undefined ||
      left === null ||
      left === '' ||
      (Array.isArray(left) && left.length === 0)
    )
  if (left === undefined || left === null) return false
  if (op === 'contains') {
    if (typeof left === 'string' && typeof right === 'string')
      return left.toLowerCase().includes(right.toLowerCase())
    if (Array.isArray(left) && typeof right === 'string') return left.includes(right)
    return false
  }
  if (op === 'in')
    return (
      Array.isArray(right) &&
      (typeof left === 'string' || typeof left === 'number') &&
      right.includes(String(left))
    )
  if (op === 'gt' || op === 'lt' || op === 'gte' || op === 'lte') {
    if (typeof left !== 'number' || typeof right !== 'number') return false
    if (op === 'gt') return left > right
    if (op === 'lt') return left < right
    if (op === 'gte') return left >= right
    return left <= right
  }
  const same =
    left === right ||
    (typeof left === 'number' && typeof right === 'string' && String(left) === right)
  return op === 'eq' ? same : !same
}

export function conditionsMatch(conditions: readonly Condition[], subject: Subject): boolean {
  return conditions.every((condition) =>
    compare(condition.op, subject[condition.field], condition.value),
  )
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function zonedParts(now: Date, timeZone: string): { day: number; minutes: number } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now)
    const weekday = parts.find((part) => part.type === 'weekday')?.value
    const hour = parts.find((part) => part.type === 'hour')?.value
    const minute = parts.find((part) => part.type === 'minute')?.value
    const day = weekday ? WEEKDAYS.indexOf(weekday) : -1
    if (day < 0 || hour === undefined || minute === undefined) return null
    return { day, minutes: Number(hour) * 60 + Number(minute) }
  } catch {
    return null
  }
}

function minutesOf(hhmm: string): number {
  const [hour, minute] = hhmm.split(':')
  return Number(hour) * 60 + Number(minute)
}

/** Null when the window is open. Otherwise the next UTC instant the window opens. */
export function nextWindowOpen(window: TimeWindow, now: Date): string | null {
  const current = zonedParts(now, window.timeZone)
  if (!current) return now.toISOString()
  const start = minutesOf(window.start)
  const end = minutesOf(window.end)
  if (window.days.includes(current.day) && current.minutes >= start && current.minutes < end)
    return null
  for (let step = 1; step <= 8 * 24 * 4; step += 1) {
    const candidate = new Date(now.getTime() + step * 15 * 60_000)
    const parts = zonedParts(candidate, window.timeZone)
    if (!parts || !window.days.includes(parts.day)) continue
    if (parts.minutes >= start && parts.minutes < start + 15) return candidate.toISOString()
  }
  return new Date(now.getTime() + 24 * 60 * 60_000).toISOString()
}

export function isDestructive(action: WorkflowAction): boolean {
  return action.type === 'delete_lead' || action.type === 'change_amount'
}

/** Subject field that tells a deal run from a lead run; lead subjects never carry it. */
export const SUBJECT_RECORD_TYPE = 'recordType'

/**
 * Why an action cannot change stored data for this subject, or null when it can. A deal run
 * changes the deal itself; a lead run can only change the lead.
 */
export function unpersistedReason(
  action: WorkflowAction,
  subjectType: 'lead' | 'deal' = 'lead',
): string | null {
  if (subjectType === 'deal') {
    if (
      action.type === 'update_deal' ||
      action.type === 'change_deal_stage' ||
      action.type === 'change_amount' ||
      action.type === 'assign_round_robin'
    )
      return null
    if (
      (action.type === 'edit_record_field' ||
        action.type === 'edit_tags' ||
        action.type === 'change_owner') &&
      action.record === 'deal'
    )
      return null
    if (
      action.type === 'update_lead_field' ||
      action.type === 'tag_lead' ||
      action.type === 'set_lead_stage' ||
      action.type === 'assign_lead' ||
      action.type === 'delete_lead' ||
      action.type === 'edit_record_field' ||
      action.type === 'edit_tags' ||
      action.type === 'change_owner'
    )
      return 'RECORD_NOT_PERSISTED'
    return null
  }
  if (action.type === 'assign_round_robin') return 'RECORD_NOT_PERSISTED'
  if (
    action.type === 'update_deal' ||
    action.type === 'change_deal_stage' ||
    action.type === 'change_amount'
  )
    return 'RECORD_NOT_PERSISTED'
  if (
    (action.type === 'edit_record_field' ||
      action.type === 'edit_tags' ||
      action.type === 'change_owner') &&
    action.record !== 'lead'
  )
    return 'RECORD_NOT_PERSISTED'
  return null
}

/** Delivery transports configured for this Core instance. */
export type DeliveryCapabilities = { email: boolean }

export const EMAIL_TRANSPORT_NOT_CONFIGURED = 'AUTOMATION_EMAIL_TRANSPORT_NOT_CONFIGURED'
export const EMAIL_RECIPIENT_MISSING = 'AUTOMATION_EMAIL_RECIPIENT_MISSING'
/** No canonical delivery channel, verified recipient and transport exist for `send_message`. */
export const MESSAGE_CHANNEL_UNAVAILABLE = 'MESSAGE_CHANNEL_UNAVAILABLE'

/** Null when `send_email` can be queued for delivery, otherwise the reason the step fails. */
export function emailBlocker(
  capabilities: DeliveryCapabilities,
  recipient: SubjectValue | undefined,
): string | null {
  if (!capabilities.email) return EMAIL_TRANSPORT_NOT_CONFIGURED
  if (typeof recipient !== 'string' || !recipient.trim()) return EMAIL_RECIPIENT_MISSING
  return null
}

function effectFor(
  action: WorkflowAction,
  confirm: boolean,
  subject: Subject,
  capabilities: DeliveryCapabilities,
): { effect: PlannedEffect; reason: string | null } {
  const unsupported = unpersistedReason(
    action,
    subject[SUBJECT_RECORD_TYPE] === 'deal' ? 'deal' : 'lead',
  )
  if (unsupported) return { effect: 'unsupported', reason: unsupported }
  if (isDestructive(action) && !confirm) return { effect: 'blocked', reason: 'CONFIRM_REQUIRED' }
  if (action.type === 'delay') return { effect: 'wait', reason: null }
  if (action.type === 'send_email') {
    const blocker = emailBlocker(capabilities, subject['email'])
    return blocker
      ? { effect: 'unsupported', reason: blocker }
      : { effect: 'outbox_pending', reason: null }
  }
  if (action.type === 'send_message')
    return { effect: 'unsupported', reason: MESSAGE_CHANNEL_UNAVAILABLE }
  return { effect: 'execute', reason: null }
}

export function planWorkflow(
  definition: WorkflowDefinition,
  subject: Subject,
  now: Date,
  confirm: boolean,
  capabilities: DeliveryCapabilities = { email: false },
): WorkflowPlan {
  const resumeAt = definition.window ? nextWindowOpen(definition.window, now) : null
  if (!conditionsMatch(definition.conditions, subject)) {
    return { outsideWindow: resumeAt !== null, resumeAt, matched: false, branchId: null, steps: [] }
  }
  const branch = definition.branches.find((item) => conditionsMatch(item.conditions, subject))
  const actions = branch ? branch.actions : definition.elseActions
  return {
    outsideWindow: resumeAt !== null,
    resumeAt,
    matched: true,
    branchId: branch?.id ?? null,
    steps: actions.map((action, position) => {
      const effect = effectFor(action, confirm, subject, capabilities)
      return {
        position,
        actionId: action.id,
        type: action.type,
        branchId: branch?.id ?? null,
        effect: effect.effect,
        reason: effect.reason,
      }
    }),
  }
}

export function findAction(
  definition: WorkflowDefinition,
  actionId: string,
): WorkflowAction | null {
  for (const branch of definition.branches) {
    const found = branch.actions.find((action) => action.id === actionId)
    if (found) return found
  }
  return definition.elseActions.find((action) => action.id === actionId) ?? null
}

const INSTALL_ORIGIN = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/
const INSTALL_PUBLIC_ID = /^[A-Za-z0-9_-]{8,80}$/

/** Public install target. The snippet posts JSON to the existing public submit route. */
export function formInstall(
  apiOrigin: string,
  publicId: string,
): { publicUrl: string; embedSnippet: string } | null {
  if (!INSTALL_ORIGIN.test(apiOrigin) || !INSTALL_PUBLIC_ID.test(publicId)) return null
  const publicUrl = `${apiOrigin}/v1/public/forms/${publicId}`
  const submitUrl = `${publicUrl}/submissions`
  const embedSnippet = [
    `<form data-aera-form="${publicId}">`,
    '<label>Email <input name="email" type="email" required></label>',
    '<button type="submit">Send</button>',
    '</form>',
    '<script>',
    '(function(){',
    `var form=document.querySelector('[data-aera-form="${publicId}"]');`,
    'if(!form)return;',
    "form.addEventListener('submit',function(event){",
    'event.preventDefault();',
    "var email=new FormData(form).get('email');",
    `fetch(${JSON.stringify(submitUrl)},{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({consent:true,values:{email:email},attribution:{source:'embed',medium:'form'}})});`,
    '});',
    '})();',
    '</script>',
  ].join('')
  return { publicUrl, embedSnippet }
}

export function delayResumeAt(action: DelayAction, now: Date): string {
  if (action.mode === 'for') return new Date(now.getTime() + action.minutes * 60_000).toISOString()
  if (action.mode === 'until') return action.until
  return nextWindowOpen(action.window, now) ?? now.toISOString()
}
