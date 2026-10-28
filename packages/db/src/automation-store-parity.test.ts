import { describe, expect, it } from 'vitest'
import { createPgliteDb, workspaces, type AeraDatabase } from './index'
import { DrizzleAutomationRepository, MemoryAutomationRepository } from './automation-repository'
import { AutomationService } from './automation-service'

const NOW = new Date('2026-10-22T12:00:00.000Z')

function service(
  repo: MemoryAutomationRepository | DrizzleAutomationRepository,
  transportStatus = 204,
) {
  let n = 0
  return new AutomationService(
    repo,
    () => NOW,
    () => `id_${++n}`,
    () => 'signing-secret',
    async () => ({ status: transportStatus }),
    { emailDelivery: true },
  )
}

async function scenario(repo: MemoryAutomationRepository | DrizzleAutomationRepository) {
  const automation = service(repo)
  const settings = await automation.getSettings('ws_auto')
  const workflow = await automation.saveWorkflow(
    'ws_auto',
    {
      name: 'Inbox',
      enabled: true,
      definition: {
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
          { id: 'hook', type: 'webhook', url: 'https://hooks.example.com/aera' },
        ],
      },
    },
    { key: null, hash: null },
  )
  const preview = await automation.preview(
    'ws_auto',
    workflow.body.id,
    { email: 'a@example.com' },
    false,
  )
  const runsBefore = await automation.listRuns(
    'ws_auto',
    {},
    {
      limit: 50,
      offset: 0,
      direction: 'desc',
    },
  )
  const form = await automation.saveForm(
    'ws_auto',
    {
      enabled: true,
      definition: {
        name: 'Site form',
        requestedMap: 'deal',
        workflowId: workflow.body.id,
        fields: [{ key: 'email', label: 'Email', type: 'email', required: true }],
      },
    },
    { key: 'form-key-123', hash: 'hash-1' },
  )
  const replay = await automation.saveForm(
    'ws_auto',
    {
      enabled: true,
      definition: {
        name: 'Site form',
        requestedMap: 'deal',
        workflowId: workflow.body.id,
        fields: [{ key: 'email', label: 'Email', type: 'email', required: true }],
      },
    },
    { key: 'form-key-123', hash: 'hash-1' },
  )
  const first = await automation.submitPublic(
    form.body.publicId,
    {
      consent: true,
      values: { email: 'A@Example.com' },
      attribution: { source: 'ads', medium: 'cpc' },
    },
    { key: null, hash: null },
  )
  const second = await automation.submitPublic(
    form.body.publicId,
    { consent: true, values: { email: 'a@example.com' }, attribution: { source: 'ads' } },
    { key: null, hash: null },
  )
  const counts = await automation.countLeads('ws_auto')
  const leads = await automation.listLeads('ws_auto', {
    limit: 20,
    offset: 0,
    direction: 'asc',
    sort: 'createdAt',
  })
  const accepted = await automation.decideLead('ws_auto', leads.body.items[0]!.id, 'accept', null)
  const tasks = await automation.listTasks('ws_auto', { limit: 20, offset: 0, direction: 'asc' })
  const outbox = await automation.listOutbox('ws_auto', { limit: 20, offset: 0, direction: 'asc' })
  const runs = await automation.listRuns(
    'ws_auto',
    { workflowId: workflow.body.id },
    {
      limit: 20,
      offset: 0,
      direction: 'asc',
    },
  )
  return {
    settings: settings.body,
    previewWrote: runsBefore.body.total !== 0,
    preview: preview.body,
    formReplay: replay.replayed,
    publicBodies: [first.body, second.body],
    counts: counts.body,
    lead: leads.body.items.map((lead) => ({
      sourceType: lead.sourceType,
      sourceName: lead.sourceName,
      email: lead.email,
      status: lead.status,
      attribution: lead.attribution,
    })),
    accepted: accepted.body.counts,
    tasks: tasks.body.items.map((task) => ({ title: task.title, status: task.status })),
    outbox: outbox.body.items.map((item) => ({
      kind: item.kind,
      status: item.status,
      signed: item.signed,
      delivered: item.delivered,
      attempt: item.attempts.map((attempt) => attempt.outcome),
    })),
    runs: runs.body.items.map((run) => ({ status: run.status, origin: run.origin })),
    persistedMap: form.body.persistedMap,
    requestedMap: form.body.requestedMap,
  }
}

describe('automation delay', () => {
  it('does not create the task until the delay has elapsed', async () => {
    let now = new Date('2026-10-22T12:00:00.000Z')
    let n = 0
    const automation = new AutomationService(
      new MemoryAutomationRepository(),
      () => now,
      () => `delay_${++n}`,
      () => 'signing-secret',
    )
    await automation.getSettings('ws_auto')
    const workflow = await automation.saveWorkflow(
      'ws_auto',
      {
        name: 'Wait',
        enabled: true,
        definition: {
          version: 1,
          trigger: { type: 'manual' },
          conditions: [],
          branches: [],
          elseActions: [
            { id: 'wait', type: 'delay', mode: 'for', minutes: 30 },
            { id: 'task', type: 'create_task', title: 'Later' },
          ],
        },
      },
      { key: null, hash: null },
    )
    const lead = await automation.createLead(
      'ws_auto',
      { sourceType: 'manual', sourceName: 'Desk', email: 'later@example.com' },
      { key: null, hash: null },
      'owner',
    )
    const enrolled = await automation.enroll('ws_auto', {
      workflowId: workflow.body.id,
      subjectType: 'lead',
      subjectId: lead.body.lead.id,
      origin: 'user',
      confirm: false,
      actorId: 'owner',
    })
    expect(enrolled.body.run).toMatchObject({ status: 'waiting' })
    expect(
      (await automation.listTasks('ws_auto', { limit: 10, offset: 0, direction: 'asc' })).body
        .total,
    ).toBe(0)
    now = new Date('2026-10-22T12:40:00.000Z')
    await automation.resumeDue('ws_auto')
    expect(
      (await automation.listTasks('ws_auto', { limit: 10, offset: 0, direction: 'asc' })).body
        .items[0]?.title,
    ).toBe('Later')
  })
})

describe('automation store parity', () => {
  it('memory and postgres agree on dedup, preview, outbox and queue counts', async () => {
    const memory = await scenario(new MemoryAutomationRepository())
    const pg = await createPgliteDb()
    try {
      await pg.db.insert(workspaces).values({
        id: 'ws_auto',
        name: 'Automation',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
      })
      const postgres = await scenario(
        new DrizzleAutomationRepository(pg.db as unknown as AeraDatabase),
      )
      expect(postgres).toEqual(memory)
      expect(memory.previewWrote).toBe(false)
      expect(memory.preview).toMatchObject({ dryRun: true, sideEffects: 'none' })
      expect(memory.preview.steps.find((step) => step.type === 'send_email')).toMatchObject({
        effect: 'outbox_pending',
        reason: null,
      })
      expect(memory.counts).toEqual({ new: 1, accepted: 0, rejected: 0, assigned: 0, total: 1 })
      expect(memory.publicBodies[1]).toMatchObject({ accepted: true, duplicate: true })
      expect(memory.outbox).toEqual([
        {
          kind: 'email',
          status: 'pending',
          signed: false,
          delivered: false,
          attempt: [],
        },
        {
          kind: 'webhook',
          status: 'succeeded',
          signed: true,
          delivered: false,
          attempt: ['succeeded'],
        },
      ])
      expect(memory.tasks).toEqual([{ title: 'Process lead', status: 'open' }])
      expect(memory.persistedMap).toBe('lead')
      expect(memory.requestedMap).toBe('deal')
      expect(JSON.stringify(memory)).not.toMatch(/signing-secret|workspaceId/)
    } finally {
      await pg.close()
    }
  }, 60_000)
})
