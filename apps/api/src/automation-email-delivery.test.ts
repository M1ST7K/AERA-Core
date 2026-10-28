import { createHash } from 'node:crypto'
import { MemoryAutomationRepository } from '@aera/db'
import { describe, expect, it, vi } from 'vitest'
import { runAutomationEmailSweep } from './automation-email-delivery'

const NOW = '2026-10-24T00:00:00.000Z'

type SeedInput = {
  email?: string | null
  body?: string
  enabled?: boolean
  outboxStatus?: 'pending' | 'retrying'
  outboxUpdatedAt?: string
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

async function seeded(input: SeedInput = {}) {
  const repository = new MemoryAutomationRepository()
  await repository.writeSettings({
    workspaceId: 'ws_1',
    enabled: input.enabled ?? true,
    updatedAt: NOW,
  })
  await repository.insertLead({
    id: 'lead_1',
    workspaceId: 'ws_1',
    sourceType: 'manual',
    sourceName: 'test',
    status: 'new',
    dedupKey: 'manual:lead_1',
    assigneeId: null,
    email: input.email === undefined ? 'buyer@example.com' : input.email,
    phone: null,
    name: 'Buyer',
    attribution: { source: null, medium: null, campaign: null, referrer: null },
    fields: {},
    tags: [],
    stage: null,
    submissionId: null,
    routingRuleId: null,
    deletedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  })
  await repository.insertWorkflow({
    id: 'wf_1',
    workspaceId: 'ws_1',
    name: 'Welcome',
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
          subject: 'Welcome',
          body: input.body === undefined ? 'Hello from AERA' : input.body,
        },
      ],
    },
    createdAt: NOW,
    updatedAt: NOW,
  })
  await repository.insertRun({
    id: 'run_1',
    workspaceId: 'ws_1',
    workflowId: 'wf_1',
    enrollmentId: 'enr_1',
    subjectType: 'lead',
    subjectId: 'lead_1',
    status: 'succeeded',
    failureReason: null,
    origin: 'workflow',
    confirm: false,
    correlationId: null,
    resumeAt: null,
    resumeAttempts: 0,
    lastResumeError: null,
    definition: null,
    startedAt: NOW,
    finishedAt: NOW,
  })
  await repository.insertStep({
    id: 'step_1',
    workspaceId: 'ws_1',
    runId: 'run_1',
    position: 0,
    actionId: 'mail',
    actionType: 'send_email',
    status: 'outbox_pending',
    failureReason: 'MAILBOX_TRANSPORT_ABSENT',
    retryCount: 0,
    branchId: null,
    outputRef: null,
    startedAt: NOW,
    finishedAt: NOW,
  })
  const payload = JSON.stringify({ subject: 'Welcome', delivered: false })
  await repository.insertOutbox({
    id: 'out_1',
    workspaceId: 'ws_1',
    kind: 'email',
    status: input.outboxStatus ?? 'pending',
    target: 'Welcome',
    bodyHash: hash(payload),
    payload,
    signed: false,
    attempts: [
      { at: NOW, outcome: 'not_sent', statusCode: null, error: 'MAILBOX_TRANSPORT_ABSENT' },
    ],
    runId: 'run_1',
    stepId: 'step_1',
    createdAt: NOW,
    updatedAt: input.outboxUpdatedAt ?? NOW,
  })
  return repository
}

describe('automation email delivery', () => {
  it('resolves the canonical lead recipient and marks success only after provider acceptance', async () => {
    const repository = await seeded()
    const mail = vi.fn(async () => ({ acceptanceId: 'provider_1' }))
    await runAutomationEmailSweep({
      repository,
      listWorkspaceIds: async () => ['ws_1'],
      mail,
      now: () => new Date('2026-10-24T00:01:00.000Z'),
    })

    expect(mail).toHaveBeenCalledWith({
      workspaceId: 'ws_1',
      to: 'buyer@example.com',
      subject: 'Welcome',
      text: 'Hello from AERA',
    })
    const outbox = await repository.getOutbox('ws_1', 'out_1')
    expect(outbox?.status).toBe('succeeded')
    expect(outbox?.target).toBe('buyer@example.com')
    expect(JSON.parse(outbox?.payload ?? '{}')).toEqual({
      to: 'buyer@example.com',
      subject: 'Welcome',
      body: 'Hello from AERA',
      delivered: true,
      acceptanceId: 'provider_1',
    })
    expect(outbox?.bodyHash).toBe(hash(outbox?.payload ?? ''))
    expect(outbox?.attempts.at(-1)?.outcome).toBe('accepted:provider_1')
    const step = (await repository.listSteps('run_1'))[0]
    expect(step?.status).toBe('succeeded')
    expect(step?.failureReason).toBeNull()
  })

  it('fails closed when the canonical lead has no email', async () => {
    const repository = await seeded({ email: null })
    const mail = vi.fn(async () => ({ acceptanceId: 'must-not-send' }))
    await runAutomationEmailSweep({
      repository,
      listWorkspaceIds: async () => ['ws_1'],
      mail,
      now: () => new Date('2026-10-24T00:01:00.000Z'),
    })

    expect(mail).not.toHaveBeenCalled()
    expect((await repository.getOutbox('ws_1', 'out_1'))?.status).toBe('failed')
    expect((await repository.getRun('ws_1', 'run_1'))?.failureReason).toBe(
      'AUTOMATION_EMAIL_RECIPIENT_MISSING',
    )
    expect((await repository.listSteps('run_1'))[0]?.status).toBe('failed')
  })

  it('does not invent delivery when the provider rejects the message', async () => {
    const repository = await seeded()
    const mail = vi.fn(async () => {
      throw new Error('smtp rejected')
    })
    await runAutomationEmailSweep({
      repository,
      listWorkspaceIds: async () => ['ws_1'],
      mail,
      now: () => new Date('2026-10-24T00:01:00.000Z'),
    })

    const outbox = await repository.getOutbox('ws_1', 'out_1')
    expect(outbox?.status).toBe('failed')
    expect(JSON.parse(outbox?.payload ?? '{}')).toEqual({ subject: 'Welcome', delivered: false })
    expect((await repository.getRun('ws_1', 'run_1'))?.failureReason).toBe(
      'AUTOMATION_EMAIL_PROVIDER_REJECTED',
    )
    expect(outbox?.attempts.at(-1)?.error).toContain('smtp rejected')
  })

  it('refuses a queued email after the workflow was edited', async () => {
    const repository = await seeded()
    const workflow = await repository.getWorkflow('ws_1', 'wf_1')
    expect(workflow).toBeTruthy()
    if (!workflow) return
    await repository.updateWorkflow({
      ...workflow,
      definition: {
        ...workflow.definition,
        elseActions: [
          { id: 'mail', type: 'send_email', subject: 'Changed', body: 'Changed after queue.' },
        ],
      },
      updatedAt: '2026-10-24T00:00:10.000Z',
    })
    const mail = vi.fn(async () => ({ acceptanceId: 'must-not-send' }))
    await runAutomationEmailSweep({
      repository,
      listWorkspaceIds: async () => ['ws_1'],
      mail,
      now: () => new Date('2026-10-24T00:01:00.000Z'),
    })

    expect(mail).not.toHaveBeenCalled()
    expect((await repository.getRun('ws_1', 'run_1'))?.failureReason).toBe(
      'AUTOMATION_EMAIL_ACTION_CHANGED',
    )
  })

  it('rejects a corrupted queued payload before contacting the provider', async () => {
    const repository = await seeded()
    const outbox = await repository.getOutbox('ws_1', 'out_1')
    expect(outbox).toBeTruthy()
    if (!outbox) return
    await repository.updateOutbox({
      ...outbox,
      payload: '{"subject":"tampered","delivered":false}',
    })
    const mail = vi.fn(async () => ({ acceptanceId: 'must-not-send' }))
    await runAutomationEmailSweep({
      repository,
      listWorkspaceIds: async () => ['ws_1'],
      mail,
      now: () => new Date('2026-10-24T00:01:00.000Z'),
    })

    expect(mail).not.toHaveBeenCalled()
    expect((await repository.getRun('ws_1', 'run_1'))?.failureReason).toBe(
      'AUTOMATION_EMAIL_OUTBOX_INTEGRITY',
    )
  })

  it('does not deliver while automation is disabled', async () => {
    const repository = await seeded({ enabled: false })
    const mail = vi.fn(async () => ({ acceptanceId: 'must-not-send' }))
    await runAutomationEmailSweep({
      repository,
      listWorkspaceIds: async () => ['ws_1'],
      mail,
      now: () => new Date('2026-10-24T00:01:00.000Z'),
    })

    expect(mail).not.toHaveBeenCalled()
    expect((await repository.getOutbox('ws_1', 'out_1'))?.status).toBe('pending')
  })

  it('marks a stale in-flight delivery uncertain instead of automatically sending twice', async () => {
    const stale = await seeded({
      outboxStatus: 'retrying',
      outboxUpdatedAt: '2026-10-23T23:50:00.000Z',
    })
    const staleMail = vi.fn(async () => ({ acceptanceId: 'must-not-send-twice' }))
    await runAutomationEmailSweep({
      repository: stale,
      listWorkspaceIds: async () => ['ws_1'],
      mail: staleMail,
      now: () => new Date('2026-10-24T00:01:00.000Z'),
    })
    expect(staleMail).not.toHaveBeenCalled()
    expect((await stale.getOutbox('ws_1', 'out_1'))?.status).toBe('failed')
    expect((await stale.getRun('ws_1', 'run_1'))?.failureReason).toBe(
      'AUTOMATION_EMAIL_DELIVERY_UNCERTAIN',
    )

    const fresh = await seeded({
      outboxStatus: 'retrying',
      outboxUpdatedAt: '2026-10-24T00:00:30.000Z',
    })
    const freshMail = vi.fn(async () => ({ acceptanceId: 'must-wait' }))
    await runAutomationEmailSweep({
      repository: fresh,
      listWorkspaceIds: async () => ['ws_1'],
      mail: freshMail,
      now: () => new Date('2026-10-24T00:01:00.000Z'),
    })
    expect(freshMail).not.toHaveBeenCalled()
    expect((await fresh.getOutbox('ws_1', 'out_1'))?.status).toBe('retrying')
  })
})
