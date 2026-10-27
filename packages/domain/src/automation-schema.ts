import {
  AUTOMATION_TRIGGERS,
  CONDITION_OPS,
  EMAIL_TRANSPORT_NOT_CONFIGURED,
  MESSAGE_CHANNEL_UNAVAILABLE,
  RECORD_TARGETS,
  type AutomationTrigger,
  type DeliveryCapabilities,
  type WorkflowAction,
} from './automation'

export const ACTION_SCHEMA_VERSION = 1

export type ActionFieldKind =
  | 'string'
  | 'text'
  | 'integer'
  | 'datetime'
  | 'enum'
  | 'member'
  | 'https_url'
  | 'field_key'
  | 'currency'
  | 'work_task'
  | 'time_window'

export type ActionField = {
  name: string
  kind: ActionFieldKind
  required: boolean
  maxLength?: number
  min?: number
  max?: number
  values?: readonly string[]
  /** Values a run can actually perform; other `values` save but fail the step. */
  supportedValues?: readonly string[]
  /** For `delay`: the field applies only to this `mode`. */
  whenMode?: string
}

/** What must exist outside the definition for the action to do its job. */
export type ActionRequirement =
  | 'email_transport'
  | 'lead_email'
  | 'public_https_endpoint'
  | 'message_channel'
  | 'persisted_record'

export type ActionMaturity = 'production' | 'unavailable'

export type ActionSchema = {
  type: WorkflowAction['type']
  fields: ActionField[]
  /** Removes or overwrites data that cannot be restored by the workflow. */
  destructive: boolean
  /** The run must be started with `confirm: true` or the step fails with `CONFIRM_REQUIRED`. */
  confirm: boolean
  supported: boolean
  unsupportedReason: string | null
  maturity: ActionMaturity
  requires: ActionRequirement[]
  /** What a run does with the step: execute now, wait, queue a delivery or call out. */
  effect: 'execute' | 'wait' | 'queue_delivery' | 'call_webhook'
}

export type TriggerSchema = {
  type: AutomationTrigger
  /** `form` — a submitted form starts the workflow; `manual` — enroll API or routing rule only. */
  startsBy: 'form' | 'manual'
  fields: ActionField[]
}

export type AutomationSchema = {
  version: number
  actions: ActionSchema[]
  triggers: TriggerSchema[]
  conditionOps: readonly string[]
  limits: {
    actionsPerList: number
    branches: number
    conditionsPerList: number
  }
}

const id: ActionField = { name: 'id', kind: 'string', required: true, maxLength: 64 }
const record: ActionField = {
  name: 'record',
  kind: 'enum',
  required: true,
  values: RECORD_TARGETS,
  supportedValues: ['lead'],
}

type StaticAction = Omit<ActionSchema, 'supported' | 'unsupportedReason' | 'maturity'> & {
  /** Fixed reason this release cannot perform the action, whatever the configuration. */
  unavailable?: string
}

const ACTIONS: StaticAction[] = [
  {
    type: 'create_task',
    fields: [
      id,
      { name: 'title', kind: 'string', required: true, maxLength: 200 },
      { name: 'assigneeId', kind: 'member', required: false, maxLength: 80 },
    ],
    destructive: false,
    confirm: false,
    requires: [],
    effect: 'execute',
  },
  {
    type: 'complete_task',
    fields: [id, { name: 'taskId', kind: 'work_task', required: true, maxLength: 80 }],
    destructive: false,
    confirm: false,
    requires: [],
    effect: 'execute',
  },
  {
    type: 'update_lead_field',
    fields: [
      id,
      { name: 'field', kind: 'field_key', required: true, maxLength: 64 },
      { name: 'value', kind: 'string', required: true, maxLength: 500 },
    ],
    destructive: false,
    confirm: false,
    requires: [],
    effect: 'execute',
  },
  {
    type: 'tag_lead',
    fields: [id, { name: 'tag', kind: 'string', required: true, maxLength: 64 }],
    destructive: false,
    confirm: false,
    requires: [],
    effect: 'execute',
  },
  {
    type: 'set_lead_stage',
    fields: [id, { name: 'stage', kind: 'string', required: true, maxLength: 64 }],
    destructive: false,
    confirm: false,
    requires: [],
    effect: 'execute',
  },
  {
    type: 'assign_lead',
    fields: [id, { name: 'assigneeId', kind: 'member', required: true, maxLength: 80 }],
    destructive: false,
    confirm: false,
    requires: [],
    effect: 'execute',
  },
  {
    type: 'delay',
    fields: [
      id,
      { name: 'mode', kind: 'enum', required: true, values: ['for', 'until', 'window'] },
      { name: 'minutes', kind: 'integer', required: true, min: 1, max: 43_200, whenMode: 'for' },
      { name: 'until', kind: 'datetime', required: true, whenMode: 'until' },
      { name: 'window', kind: 'time_window', required: true, whenMode: 'window' },
    ],
    destructive: false,
    confirm: false,
    requires: [],
    effect: 'wait',
  },
  {
    type: 'webhook',
    fields: [id, { name: 'url', kind: 'https_url', required: true, maxLength: 500 }],
    destructive: false,
    confirm: false,
    requires: ['public_https_endpoint'],
    effect: 'call_webhook',
  },
  {
    type: 'send_email',
    fields: [
      id,
      { name: 'subject', kind: 'string', required: true, maxLength: 200 },
      { name: 'body', kind: 'text', required: true, maxLength: 8000 },
    ],
    destructive: false,
    confirm: false,
    requires: ['email_transport', 'lead_email'],
    effect: 'queue_delivery',
  },
  {
    type: 'send_message',
    fields: [id, { name: 'body', kind: 'text', required: true, maxLength: 2000 }],
    destructive: false,
    confirm: false,
    requires: ['message_channel'],
    effect: 'queue_delivery',
    unavailable: MESSAGE_CHANNEL_UNAVAILABLE,
  },
  {
    type: 'delete_lead',
    fields: [id],
    destructive: true,
    confirm: true,
    requires: [],
    effect: 'execute',
  },
  {
    type: 'edit_record_field',
    fields: [
      id,
      record,
      { name: 'field', kind: 'field_key', required: true, maxLength: 64 },
      { name: 'value', kind: 'string', required: true, maxLength: 500 },
    ],
    destructive: false,
    confirm: false,
    requires: ['persisted_record'],
    effect: 'execute',
  },
  {
    type: 'edit_tags',
    fields: [id, record, { name: 'tag', kind: 'string', required: true, maxLength: 64 }],
    destructive: false,
    confirm: false,
    requires: ['persisted_record'],
    effect: 'execute',
  },
  {
    type: 'change_owner',
    fields: [id, record, { name: 'ownerId', kind: 'member', required: true, maxLength: 80 }],
    destructive: false,
    confirm: false,
    requires: ['persisted_record'],
    effect: 'execute',
  },
  {
    type: 'update_deal',
    fields: [
      id,
      { name: 'field', kind: 'field_key', required: true, maxLength: 64 },
      { name: 'value', kind: 'string', required: true, maxLength: 500 },
    ],
    destructive: false,
    confirm: false,
    requires: ['persisted_record'],
    effect: 'execute',
    unavailable: 'RECORD_NOT_PERSISTED',
  },
  {
    type: 'change_deal_stage',
    fields: [id, { name: 'stage', kind: 'string', required: true, maxLength: 64 }],
    destructive: false,
    confirm: false,
    requires: ['persisted_record'],
    effect: 'execute',
    unavailable: 'RECORD_NOT_PERSISTED',
  },
  {
    type: 'change_amount',
    fields: [
      id,
      { name: 'amountMinor', kind: 'integer', required: true, min: 0 },
      { name: 'currency', kind: 'currency', required: true },
    ],
    destructive: true,
    confirm: true,
    requires: ['persisted_record'],
    effect: 'execute',
    unavailable: 'RECORD_NOT_PERSISTED',
  },
]

const FORM_TRIGGERS: readonly AutomationTrigger[] = ['form_submitted', 'inbound_received']

/**
 * The editor contract. `supported: false` actions can be saved for compatibility but every run
 * fails at that step with `unsupportedReason`.
 */
export function automationSchema(capabilities: DeliveryCapabilities): AutomationSchema {
  return {
    version: ACTION_SCHEMA_VERSION,
    actions: ACTIONS.map(({ unavailable, ...action }) => {
      const reason =
        action.type === 'send_email' && !capabilities.email
          ? EMAIL_TRANSPORT_NOT_CONFIGURED
          : (unavailable ?? null)
      return {
        ...action,
        supported: reason === null,
        unsupportedReason: reason,
        maturity: reason === null ? 'production' : 'unavailable',
      }
    }),
    triggers: AUTOMATION_TRIGGERS.map((type) => ({
      type,
      startsBy: FORM_TRIGGERS.includes(type) ? 'form' : 'manual',
      fields:
        type === 'recurring'
          ? [{ name: 'everyMinutes', kind: 'integer', required: true, min: 5, max: 43_200 }]
          : FORM_TRIGGERS.includes(type)
            ? [{ name: 'formId', kind: 'string', required: false, maxLength: 80 }]
            : [],
    })),
    conditionOps: CONDITION_OPS,
    limits: { actionsPerList: 32, branches: 8, conditionsPerList: 16 },
  }
}
