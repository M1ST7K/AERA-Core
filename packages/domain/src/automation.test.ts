import { describe, expect, it } from 'vitest'
import {
  formInstall,
  isPublicHttpsUrl,
  leadDedupKey,
  parseWorkflowDefinition,
  planWorkflow,
} from './automation'

const definition = {
  version: 1,
  trigger: { type: 'form_submitted' },
  conditions: [],
  branches: [
    {
      id: 'vip',
      conditions: [{ field: 'email', op: 'contains', value: '@vip.test' }],
      actions: [{ id: 'tag', type: 'tag_lead', tag: 'vip' }],
    },
  ],
  elseActions: [
    { id: 'task', type: 'create_task', title: 'Process lead' },
    { id: 'mail', type: 'send_email', subject: 'Thanks', body: 'Thanks for contacting us.' },
    { id: 'drop', type: 'delete_lead' },
    { id: 'deal', type: 'change_deal_stage', stage: 'won' },
  ],
}

describe('automation planning', () => {
  it('plans the first matching branch and refuses destructive or unpersisted steps', () => {
    const parsed = parseWorkflowDefinition(definition)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const vip = planWorkflow(
      parsed.value,
      { email: 'a@vip.test' },
      new Date('2026-10-22T12:00:00.000Z'),
      false,
    )
    expect(vip.branchId).toBe('vip')
    expect(vip.steps.map((step) => step.type)).toEqual(['tag_lead'])
    const other = planWorkflow(
      parsed.value,
      { email: 'a@example.com' },
      new Date('2026-10-22T12:00:00.000Z'),
      false,
    )
    expect(other.branchId).toBeNull()
    expect(other.steps.map((step) => [step.type, step.effect, step.reason])).toEqual([
      ['create_task', 'execute', null],
      ['send_email', 'unsupported', 'AUTOMATION_EMAIL_TRANSPORT_NOT_CONFIGURED'],
      ['delete_lead', 'blocked', 'CONFIRM_REQUIRED'],
      ['change_deal_stage', 'unsupported', 'RECORD_NOT_PERSISTED'],
    ])
  })

  it('plans send_email from delivery capability and recipient', () => {
    const parsed = parseWorkflowDefinition(definition)
    if (!parsed.ok) throw new Error('definition')
    const at = new Date('2026-10-22T12:00:00.000Z')
    const email = (subject: Record<string, string | null>) =>
      planWorkflow(parsed.value, subject, at, false, { email: true }).steps.find(
        (step) => step.type === 'send_email',
      )
    expect(email({ email: 'a@example.com' })).toMatchObject({
      effect: 'outbox_pending',
      reason: null,
    })
    expect(email({ email: ' ' })).toMatchObject({
      effect: 'unsupported',
      reason: 'AUTOMATION_EMAIL_RECIPIENT_MISSING',
    })
    expect(email({ email: null })).toMatchObject({
      reason: 'AUTOMATION_EMAIL_RECIPIENT_MISSING',
    })
  })

  it('requires a body for newly saved email actions', () => {
    const parsed = parseWorkflowDefinition({
      ...definition,
      branches: [],
      elseActions: [{ id: 'mail', type: 'send_email', subject: 'Thanks' }],
    })
    expect(parsed).toEqual({ ok: false, fields: { 'elseActions.0.body': 'REQUIRED' } })
  })

  it('deduplicates on normalized email and rejects private webhook hosts', () => {
    expect(leadDedupKey('form', { email: ' A@Example.com ' }, null)).toBe(
      'form:email:a@example.com',
    )
    expect(leadDedupKey('manual', {}, null)).toBeNull()
    expect(isPublicHttpsUrl('https://hooks.example.com/aera')).toBe(true)
    expect(isPublicHttpsUrl('http://hooks.example.com/aera')).toBe(false)
    expect(isPublicHttpsUrl('https://127.0.0.1/hook')).toBe(false)
    expect(isPublicHttpsUrl('https://user:secret@hooks.example.com/a')).toBe(false)
  })

  it('builds an install snippet that posts to the public form and hides the workspace', () => {
    const install = formInstall('https://api.example.com', 'publicform1')
    expect(install).toEqual({
      publicUrl: 'https://api.example.com/v1/public/forms/publicform1',
      embedSnippet: expect.stringContaining(
        'fetch("https://api.example.com/v1/public/forms/publicform1/submissions"',
      ),
    })
    expect(install?.embedSnippet).toContain('consent:true')
    expect(install?.embedSnippet).not.toMatch(/workspace|ws_/)
    expect(formInstall('https://api.example.com/v1', 'publicform1')).toBeNull()
    expect(formInstall('https://api.example.com', 'short')).toBeNull()
  })
})
