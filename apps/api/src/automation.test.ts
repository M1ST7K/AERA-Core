import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string
let memberToken: string
const calls: string[] = []

const auth = (value = token) => ({
  authorization: `Bearer ${value}`,
  'content-type': 'application/json',
})

beforeAll(async () => {
  ctx = await bootstrapDemoApi({
    webhookTransport: async ({ url, headers }) => {
      calls.push(`${url} ${headers['x-aera-signature'] ?? ''}`)
      return { status: 204 }
    },
  })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await session.json()) as AuthSessionDto).accessToken
  const at = '2026-10-22T12:00:00.000Z'
  await ctx.auth.store.ensureUser({
    id: 'user_auto_member',
    email: 'member@example.com',
    displayName: 'Member',
    createdAt: at,
    emailVerifiedAt: at,
  })
  await ctx.runtime.store.addMembership({
    workspaceId: DEMO_WORKSPACE_ID,
    userId: 'user_auto_member',
    role: 'member',
  })
  const issued = await ctx.auth.issueSession('user_auto_member', 'test')
  memberToken = issued.accessToken
})

describe('automation API', () => {
  it('gates entitlement, permissions, channels, dedup, preview and destructive actions', async () => {
    const settings = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/settings`,
      {
        headers: auth(),
      },
    )
    expect(settings.status).toBe(200)
    expect(await settings.json()).toEqual({ automationEnabled: true })

    // A member works the inbox but cannot change automations.
    const denied = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/workflows`,
      {
        method: 'POST',
        headers: auth(memberToken),
        body: JSON.stringify({ name: 'Member flow' }),
      },
    )
    expect(denied.status).toBe(403)
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe(
      'PERMISSION_DENIED',
    )

    const channel = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/leads`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ sourceType: 'telephony', sourceName: 'Phone' }),
    })
    expect(channel.status).toBe(422)
    expect(((await channel.json()) as { error: { code: string } }).error.code).toBe(
      'CHANNEL_NOT_INGESTED',
    )

    const workflowResponse = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/workflows`,
      {
        method: 'POST',
        headers: { ...auth(), 'idempotency-key': 'workflow-key-1' },
        body: JSON.stringify({
          name: 'Form follow-up',
          enabled: true,
          definition: {
            version: 1,
            trigger: { type: 'form_submitted' },
            conditions: [],
            branches: [],
            elseActions: [
              { id: 'task', type: 'create_task', title: 'Call the lead' },
              { id: 'hook', type: 'webhook', url: 'https://hooks.example.com/aera' },
              { id: 'drop', type: 'delete_lead' },
              { id: 'deal', type: 'change_deal_stage', stage: 'won' },
              {
                id: 'mail',
                type: 'send_email',
                subject: 'Thanks',
                body: 'Thanks for contacting us.',
              },
            ],
          },
        }),
      },
    )
    expect(workflowResponse.status).toBe(201)
    const workflow = (await workflowResponse.json()) as { id: string; webhookActions: string[] }
    expect(workflow.webhookActions).toEqual(['hook'])
    expect(JSON.stringify(workflow)).not.toMatch(/secret/i)

    const runsBefore = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/runs?workflowId=${workflow.id}`,
      { headers: auth() },
    )
    const preview = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/workflows/${workflow.id}/preview`,
      {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({ subject: { email: 'a@example.com' }, confirm: false }),
      },
    )
    expect(preview.status).toBe(200)
    const plan = (await preview.json()) as {
      dryRun: boolean
      sideEffects: string
      steps: Array<{ type: string; effect: string; reason: string | null }>
    }
    expect(plan).toMatchObject({ dryRun: true, sideEffects: 'none' })
    expect(plan.steps.map((step) => [step.effect, step.reason])).toEqual([
      ['execute', null],
      ['execute', null],
      ['blocked', 'CONFIRM_REQUIRED'],
      ['unsupported', 'RECORD_NOT_PERSISTED'],
      ['unsupported', 'AUTOMATION_EMAIL_TRANSPORT_NOT_CONFIGURED'],
    ])
    const runsAfter = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/runs?workflowId=${workflow.id}`,
      { headers: auth() },
    )
    expect(((await runsBefore.json()) as { total: number }).total).toBe(
      ((await runsAfter.json()) as { total: number }).total,
    )

    const formResponse = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/forms`,
      {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({
          enabled: true,
          definition: {
            name: 'Заявка',
            requestedMap: 'deal',
            workflowId: workflow.id,
            fields: [
              { key: 'email', label: 'Email', type: 'email', required: true },
              { key: 'name', label: 'Name', type: 'text', required: false },
            ],
            layout: [{ key: 'email', width: 'full' }],
          },
        }),
      },
    )
    expect(formResponse.status).toBe(201)
    const form = (await formResponse.json()) as {
      publicId: string
      id: string
      persistedMap: string
      publicUrl: string
      embedSnippet: string
    }
    expect(form.persistedMap).toBe('lead')
    expect(form.publicUrl).toBe(`http://localhost/v1/public/forms/${form.publicId}`)
    expect(form.embedSnippet).toContain(`${form.publicUrl}/submissions`)
    expect(form.embedSnippet).not.toMatch(/workspace|ws_demo/)

    const publicForm = await ctx.app.request(`/v1/public/forms/${form.publicId}`)
    const publicBody = await publicForm.json()
    expect(publicForm.status).toBe(200)
    expect(JSON.stringify(publicBody)).not.toMatch(/workspace|secret|ws_demo|member/i)

    const missingConsent = await ctx.app.request(`/v1/public/forms/${form.publicId}/submissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values: { email: 'lead@example.com' } }),
    })
    expect(missingConsent.status).toBe(400)

    const submitted = await ctx.app.request(`/v1/public/forms/${form.publicId}/submissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'submit-key-01' },
      body: JSON.stringify({
        consent: true,
        values: { email: 'Lead@Example.com', name: 'Ada' },
        attribution: { source: 'site', medium: 'organic' },
      }),
    })
    expect(submitted.status).toBe(201)
    const submission = (await submitted.json()) as {
      submissionId: string
      accepted: boolean
      duplicate: boolean
    }
    expect(submission).toEqual({
      submissionId: expect.any(String),
      accepted: true,
      duplicate: false,
    })
    expect(JSON.stringify(submission)).not.toMatch(/workspace|ws_demo/)

    const replay = await ctx.app.request(`/v1/public/forms/${form.publicId}/submissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'submit-key-01' },
      body: JSON.stringify({
        consent: true,
        values: { email: 'Lead@Example.com', name: 'Ada' },
        attribution: { source: 'site', medium: 'organic' },
      }),
    })
    expect(replay.status).toBe(201)
    expect(await replay.json()).toEqual(submission)

    const duplicate = await ctx.app.request(`/v1/public/forms/${form.publicId}/submissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ consent: true, values: { email: 'lead@example.com' } }),
    })
    expect(duplicate.status).toBe(201)
    expect(((await duplicate.json()) as { duplicate: boolean }).duplicate).toBe(true)

    const installed = await ctx.app.request(`${form.publicUrl}/submissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        consent: true,
        values: { email: 'lead@example.com' },
        attribution: { source: 'embed', medium: 'form' },
      }),
    })
    expect(installed.status).toBe(201)
    expect(((await installed.json()) as { duplicate: boolean }).duplicate).toBe(true)

    const counts = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/leads/counts`,
      {
        headers: auth(),
      },
    )
    expect(await counts.json()).toMatchObject({ total: 1 })

    const leads = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/leads?sort=createdAt&direction=asc`,
      {
        headers: auth(),
      },
    )
    const queue = (await leads.json()) as {
      items: Array<{ id: string; status: string; email: string; attribution: { source: string } }>
    }
    expect(queue.items).toHaveLength(1)
    expect(queue.items[0]).toMatchObject({
      email: 'Lead@Example.com',
      attribution: { source: 'site' },
    })

    const accepted = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/leads/${queue.items[0]!.id}/accept`,
      { method: 'POST', headers: auth() },
    )
    expect(accepted.status).toBe(200)
    expect(
      ((await accepted.json()) as { lead: { status: string }; counts: { accepted: number } }).lead
        .status,
    ).toBe('accepted')

    const runs = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/runs?workflowId=${workflow.id}`,
      {
        headers: auth(),
      },
    )
    const runList = (await runs.json()) as {
      items: Array<{ id: string; status: string; failureReason: string | null }>
    }
    expect(runList.items.length).toBeGreaterThan(0)

    const workTasks = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/tasks?entityType=lead&entityId=${queue.items[0]!.id}`,
      { headers: auth() },
    )
    expect(workTasks.status).toBe(200)
    const canonical = (await workTasks.json()) as {
      items: Array<{ id: string; title: string; origin: string; status: string }>
    }
    expect(canonical.items).toEqual([
      expect.objectContaining({ title: 'Call the lead', origin: 'workflow', status: 'open' }),
    ])
    const taskDetail = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/tasks/${canonical.items[0]!.id}`,
      { headers: auth() },
    )
    const associations = (
      (await taskDetail.json()) as { associations: Array<{ entityType: string; entityId: string }> }
    ).associations
    expect(associations).toEqual(
      expect.arrayContaining([
        { entityType: 'lead', entityId: queue.items[0]!.id },
        { entityType: 'workflow', entityId: workflow.id },
        { entityType: 'workflow_run', entityId: runList.items.at(-1)!.id },
      ]),
    )

    const patched = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/tasks/${canonical.items[0]!.id}`,
      {
        method: 'PATCH',
        headers: { ...auth(), 'idempotency-key': 'patch-provenance-0001' },
        body: JSON.stringify({ version: 1, title: 'Call the lead today', associations: [] }),
      },
    )
    expect(patched.status).toBe(200)
    const afterPatch = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/tasks/${canonical.items[0]!.id}`,
      { headers: auth() },
    )
    expect(
      ((await afterPatch.json()) as { associations: Array<{ entityType: string }> }).associations
        .map((link) => link.entityType)
        .sort(),
    ).toEqual(['lead', 'workflow', 'workflow_run'])

    const detail = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/runs/${runList.items[0]!.id}`,
      {
        headers: auth(),
      },
    )
    const run = (await detail.json()) as {
      steps: Array<{ actionType: string; status: string; failureReason: string | null }>
    }
    expect(run.steps.find((step) => step.actionType === 'delete_lead')).toMatchObject({
      status: 'failed',
      failureReason: 'CONFIRM_REQUIRED',
    })
    expect(run.steps.find((step) => step.actionType === 'change_deal_stage')?.status).toBe('queued')
    const leadAfter = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/leads/${queue.items[0]!.id}/accept`,
      {
        method: 'POST',
        headers: auth(),
      },
    )
    expect(
      ((await leadAfter.json()) as { lead: { deletedAt: string | null } }).lead.deletedAt,
    ).toBeNull()

    const outbox = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/outbox`, {
      headers: auth(),
    })
    const messages = (await outbox.json()) as {
      items: Array<{ kind: string; status: string; delivered: boolean }>
    }
    expect(messages.items.some((item) => item.kind === 'email')).toBe(false)
    expect(messages.items.find((item) => item.kind === 'webhook')).toMatchObject({
      status: 'succeeded',
      delivered: false,
    })
    expect(calls.some((call) => call.startsWith('https://hooks.example.com/aera sha256='))).toBe(
      true,
    )

    const dealWorkflow = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/workflows`,
      {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({
          name: 'Deal stage',
          enabled: true,
          definition: {
            version: 1,
            trigger: { type: 'manual' },
            conditions: [],
            branches: [],
            elseActions: [{ id: 'deal', type: 'change_deal_stage', stage: 'won' }],
          },
        }),
      },
    )
    const deal = (await dealWorkflow.json()) as { id: string }
    const dealRun = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/workflows/${deal.id}/enroll`,
      {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({ subjectId: queue.items[0]!.id, origin: 'user', confirm: true }),
      },
    )
    expect(dealRun.status).toBe(201)
    const dealBody = (await dealRun.json()) as { run: { id: string } }
    const dealDetail = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/runs/${dealBody.run.id}`,
      { headers: auth() },
    )
    expect(await dealDetail.json()).toMatchObject({
      status: 'failed',
      failureReason: 'RECORD_NOT_PERSISTED',
      steps: [
        {
          actionType: 'change_deal_stage',
          status: 'failed',
          failureReason: 'RECORD_NOT_PERSISTED',
        },
      ],
    })

    const ai = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/workflows/${workflow.id}/enroll`,
      {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({ subjectId: queue.items[0]!.id, origin: 'ai', confirm: true }),
      },
    )
    expect(ai.status).toBe(403)
    expect(((await ai.json()) as { error: { code: string } }).error.code).toBe(
      'UNATTENDED_ORIGIN_REFUSED',
    )

    const hidden = await ctx.app.request('/v1/public/forms/missing-form')
    expect(hidden.status).toBe(404)
    expect(JSON.stringify(await hidden.json())).not.toMatch(/ws_demo|workspaceId/)

    const rule = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/routing-rules`,
      {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({
          name: 'Desk queue',
          enabled: true,
          priority: 10,
          sourceType: 'manual',
          assigneeId: 'user_demo_owner',
        }),
      },
    )
    expect(rule.status).toBe(201)
    const routed = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/leads`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({
        sourceType: 'manual',
        sourceName: 'Desk',
        email: 'routed@example.com',
        attribution: { source: 'desk' },
      }),
    })
    expect(routed.status).toBe(201)
    expect(await routed.json()).toMatchObject({
      duplicate: false,
      lead: {
        status: 'assigned',
        assigneeId: 'user_demo_owner',
        sourceType: 'manual',
        sourceName: 'Desk',
      },
    })
    const off = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/settings`, {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ automationEnabled: false }),
    })
    expect(off.status).toBe(200)
    const blocked = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/leads`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({
        sourceType: 'manual',
        sourceName: 'Desk',
        email: 'later@example.com',
      }),
    })
    expect(blocked.status).toBe(403)
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe(
      'AUTOMATION_NOT_ENTITLED',
    )
    await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/automation/settings`, {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ automationEnabled: true }),
    })
  })

  it('previews without writing and never queues an email nobody can deliver', async () => {
    const base = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
    const created = await ctx.app.request(`${base}/automation/workflows`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({
        name: 'Email only',
        enabled: true,
        definition: {
          version: 1,
          trigger: { type: 'manual' },
          conditions: [],
          branches: [],
          elseActions: [
            {
              id: 'mail',
              type: 'send_email',
              subject: 'Здравствуйте',
              body: 'Мы получили заявку.',
            },
          ],
        },
      }),
    })
    const workflow = (await created.json()) as { id: string }
    const totals = async () =>
      Promise.all(
        ['automation/runs', 'automation/outbox', 'automation/leads', 'tasks'].map(
          async (path) =>
            (
              (await (await ctx.app.request(`${base}/${path}`, { headers: auth() })).json()) as {
                total: number
              }
            ).total,
        ),
      )
    const before = await totals()
    const preview = await ctx.app.request(`${base}/automation/workflows/${workflow.id}/preview`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ subject: { email: 'a@example.com' }, confirm: true }),
    })
    expect(await preview.json()).toMatchObject({
      dryRun: true,
      sideEffects: 'none',
      steps: [
        {
          type: 'send_email',
          effect: 'unsupported',
          reason: 'AUTOMATION_EMAIL_TRANSPORT_NOT_CONFIGURED',
        },
      ],
    })
    expect(await totals()).toEqual(before)

    const lead = await ctx.app.request(`${base}/automation/leads`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ sourceType: 'manual', sourceName: 'Desk', email: 'mail@example.com' }),
    })
    const leadId = ((await lead.json()) as { lead: { id: string } }).lead.id
    const enrolled = await ctx.app.request(`${base}/automation/workflows/${workflow.id}/enroll`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ subjectId: leadId, origin: 'user', confirm: false }),
    })
    expect(enrolled.status).toBe(201)
    const runId = ((await enrolled.json()) as { run: { id: string } }).run.id
    const detail = await ctx.app.request(`${base}/automation/runs/${runId}`, { headers: auth() })
    expect(await detail.json()).toMatchObject({
      status: 'failed',
      failureReason: 'AUTOMATION_EMAIL_TRANSPORT_NOT_CONFIGURED',
      steps: [{ actionType: 'send_email', status: 'failed' }],
    })
    const outbox = (await (
      await ctx.app.request(`${base}/automation/outbox`, { headers: auth() })
    ).json()) as { items: Array<{ kind: string; runId: string | null }> }
    expect(outbox.items.some((item) => item.runId === runId)).toBe(false)
  })
})
