import { describe, expect, it } from 'vitest'
import {
  isDestructive,
  unpersistedReason,
  parseWorkflowDefinition,
  planWorkflow,
  type WorkflowAction,
} from './automation'
import { automationSchema, type ActionField, type ActionSchema } from './automation-schema'

const SAMPLE: Record<ActionField['kind'], (field: ActionField) => unknown> = {
  string: () => 'x',
  text: () => 'Текст',
  integer: (field) => field.min ?? 1,
  datetime: () => '2026-11-01T10:00:00.000Z',
  enum: (field) => field.supportedValues?.[0] ?? field.values?.[0],
  member: () => 'user_1',
  https_url: () => 'https://hooks.example.com/aera',
  field_key: () => 'note',
  currency: () => 'RUB',
  work_task: () => 'task_1',
  time_window: () => ({ days: [1], start: '09:00', end: '18:00', timeZone: 'Europe/Moscow' }),
  deal_stage: () => 'stg_1',
  members: () => ['user_1', 'user_2'],
}

/** Actions that change a deal; they run in deal workflows only. */
const DEAL_ONLY = new Set([
  'update_deal',
  'change_deal_stage',
  'change_amount',
  'assign_round_robin',
])

function sample(action: ActionSchema, omit?: string): Record<string, unknown> {
  const value: Record<string, unknown> = { type: action.type }
  for (const field of action.fields) {
    if (field.name === omit) continue
    if (field.whenMode && field.whenMode !== 'for') continue
    value[field.name] = field.name === 'id' ? 'a1' : SAMPLE[field.kind](field)
  }
  return value
}

function parse(action: Record<string, unknown>) {
  return parseWorkflowDefinition({
    version: 1,
    trigger: { type: 'manual' },
    conditions: [],
    branches: [],
    elseActions: [action],
  })
}

const ALL_TYPES = [
  'assign_lead',
  'assign_round_robin',
  'change_amount',
  'change_deal_stage',
  'change_owner',
  'complete_task',
  'create_task',
  'delay',
  'delete_lead',
  'edit_record_field',
  'edit_tags',
  'send_email',
  'send_message',
  'set_lead_stage',
  'tag_lead',
  'update_deal',
  'update_lead_field',
  'webhook',
]

describe('automation action schema', () => {
  const schema = automationSchema({ email: true })

  it('describes every action the parser accepts, exactly once', () => {
    expect(schema.actions.map((action) => action.type).sort()).toEqual(ALL_TYPES)
  })

  it('a value built from the schema parses, and each required field is enforced', () => {
    for (const action of schema.actions) {
      const parsed = parse(sample(action))
      expect(parsed.ok, action.type).toBe(true)
      for (const field of action.fields) {
        if (!field.required || field.whenMode) continue
        expect(parse(sample(action, field.name)).ok, `${action.type}.${field.name}`).toBe(false)
      }
    }
  })

  it('destructive and confirm match the runtime, and support matches the preview', () => {
    for (const capabilities of [{ email: true }, { email: false }]) {
      for (const action of automationSchema(capabilities).actions) {
        const parsed = parse(sample(action))
        if (!parsed.ok) throw new Error(action.type)
        const value = parsed.value.elseActions[0] as WorkflowAction
        expect(action.destructive, action.type).toBe(isDestructive(value))
        expect(action.confirm, action.type).toBe(isDestructive(value))
        const [step] = planWorkflow(
          parsed.value,
          DEAL_ONLY.has(action.type)
            ? { recordType: 'deal', email: 'a@example.com' }
            : { email: 'a@example.com' },
          new Date('2026-10-27T09:00:00.000Z'),
          true,
          capabilities,
        ).steps
        expect(step?.effect === 'unsupported', action.type).toBe(!action.supported)
        if (!action.supported) expect(step?.reason, action.type).toBe(action.unsupportedReason)
      }
    }
  })

  it('subjects match the workflows where the runtime performs the step', () => {
    for (const action of schema.actions) {
      const parsed = parse(sample(action))
      if (!parsed.ok) throw new Error(action.type)
      const value = parsed.value.elseActions[0] as WorkflowAction
      for (const subject of ['lead', 'deal'] as const) {
        const withRecord =
          'record' in value ? ({ ...value, record: subject } as WorkflowAction) : value
        expect(unpersistedReason(withRecord, subject) === null, `${action.type}/${subject}`).toBe(
          action.subjects.includes(subject),
        )
      }
    }
  })

  it('send_message is never offered as production; send_email follows the transport', () => {
    const message = schema.actions.find((action) => action.type === 'send_message')
    expect(message).toMatchObject({
      supported: false,
      maturity: 'unavailable',
      unsupportedReason: 'MESSAGE_CHANNEL_UNAVAILABLE',
    })
    expect(schema.actions.find((action) => action.type === 'send_email')).toMatchObject({
      supported: true,
      maturity: 'production',
      requires: ['email_transport', 'lead_email'],
    })
    expect(
      automationSchema({ email: false }).actions.find((action) => action.type === 'send_email'),
    ).toMatchObject({
      supported: false,
      unsupportedReason: 'AUTOMATION_EMAIL_TRANSPORT_NOT_CONFIGURED',
    })
    const mature = schema.actions.filter((action) => action.maturity === 'production')
    expect(mature.map((action) => action.type).sort()).toEqual([
      'assign_lead',
      'assign_round_robin',
      'change_amount',
      'change_deal_stage',
      'change_owner',
      'complete_task',
      'create_task',
      'delay',
      'delete_lead',
      'edit_record_field',
      'edit_tags',
      'send_email',
      'set_lead_stage',
      'tag_lead',
      'update_deal',
      'update_lead_field',
      'webhook',
    ])
  })

  it('forms start lead workflows and deal events start deal workflows on their own', () => {
    expect(
      schema.triggers.filter((trigger) => trigger.startsBy === 'form').map((t) => t.type),
    ).toEqual(['inbound_received', 'form_submitted'])
    expect(
      schema.triggers.filter((trigger) => trigger.startsBy === 'record').map((t) => t.type),
    ).toEqual(['record_created', 'record_updated', 'stage_changed'])
    expect(
      schema.triggers.every(
        (trigger) => (trigger.startsBy === 'record') === (trigger.subject === 'deal'),
      ),
    ).toBe(true)
  })
})
