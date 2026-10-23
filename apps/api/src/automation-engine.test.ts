import {
  evaluateConditions,
  nextWindowStart,
  validateWorkflowDefinition,
  type AutomationEvent,
  type WorkflowDefinition,
} from '@aera/domain'
import { describe, expect, it } from 'vitest'
import {
  ActionError,
  ActionRegistry,
  MemoryWorkflowRunStore,
  validateWorkflow,
  WorkflowEngine,
  type ActionHandler,
  type Workflow,
} from './automation-engine'

const T0 = new Date('2026-10-22T10:00:00.000Z')

function event(overrides: Partial<AutomationEvent> = {}): AutomationEvent {
  return {
    id: 'evt_1',
    workspaceId: 'ws_a',
    type: 'lead.created',
    subject: { type: 'lead', id: 'lead_1' },
    occurredAt: T0.toISOString(),
    actorId: 'usr_1',
    origin: 'user',
    correlationId: 'cor_1',
    data: { status: 'new', source: 'form', hasEmail: true },
    ...overrides,
  }
}

function setup(
  definition: WorkflowDefinition,
  handlers: ActionHandler[],
  lead: Record<string, string | boolean | null> | null = { status: 'new', source: 'form' },
) {
  let clock = T0
  const store = new MemoryWorkflowRunStore()
  const registry = new ActionRegistry()
  for (const handler of handlers) registry.register(handler)
  const workflow: Workflow = {
    id: 'wf_1',
    workspaceId: 'ws_a',
    name: 'Test',
    description: '',
    enabled: true,
    version: 1,
    definition,
    createdBy: 'usr_1',
    updatedBy: 'usr_1',
    createdAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
  }
  store.workflows.set(workflow.id, workflow)
  const engine = new WorkflowEngine(store, registry, { lead: async () => lead }, () => clock)
  return {
    store,
    engine,
    workflow,
    advanceClock: (seconds: number) => {
      clock = new Date(clock.getTime() + seconds * 1000)
    },
  }
}

function recorder(type = 'test.record', fail?: () => never) {
  const calls: Record<string, unknown>[] = []
  const handler: ActionHandler = {
    type,
    subjectTypes: ['lead'],
    validate: (config) =>
      typeof config['label'] === 'string' ? [] : [{ path: 'label', code: 'REQUIRED' }],
    describe: (config) => ({ label: String(config['label']) }),
    execute: async (context) => {
      if (fail) fail()
      calls.push(context.config)
      return { ok: true }
    },
  }
  return { handler, calls }
}

const linear = (type = 'test.record'): WorkflowDefinition => ({
  trigger: { type: 'lead.created', filters: [{ field: 'source', op: 'eq', value: 'form' }] },
  entryStepId: 'a',
  steps: [
    { id: 'a', kind: 'action', action: { type, config: { label: 'first' } }, next: 'wait' },
    { id: 'wait', kind: 'delay', delay: { seconds: 3600 }, next: 'b' },
    { id: 'b', kind: 'action', action: { type, config: { label: 'second' } }, next: null },
  ],
})

describe('workflow definition', () => {
  it('rejects unknown triggers, actions, dangling steps and cycles', () => {
    const types = new Set(['test.record'])
    expect(
      validateWorkflowDefinition(
        { trigger: { type: 'nope', filters: [] }, entryStepId: null, steps: [] },
        types,
      ),
    ).toContainEqual({ path: 'trigger.type', code: 'UNKNOWN_TRIGGER' })
    expect(
      validateWorkflowDefinition(
        {
          trigger: { type: 'lead.created', filters: [] },
          entryStepId: 'a',
          steps: [{ id: 'a', kind: 'action', action: { type: 'x', config: {} }, next: 'zz' }],
        },
        types,
      ),
    ).toEqual([
      { path: 'steps[0].action.type', code: 'UNKNOWN_ACTION' },
      { path: 'steps[0].next', code: 'UNKNOWN_STEP' },
    ])
    expect(
      validateWorkflowDefinition(
        {
          trigger: { type: 'lead.created', filters: [] },
          entryStepId: 'a',
          steps: [
            { id: 'a', kind: 'delay', delay: { seconds: 1 }, next: 'b' },
            { id: 'b', kind: 'delay', delay: { seconds: 1 }, next: 'a' },
          ],
        },
        types,
      ),
    ).toEqual([{ path: 'steps', code: 'CYCLE' }])
  })

  it('checks condition fields and enum options against the trigger', () => {
    const issues = validateWorkflowDefinition(
      {
        trigger: {
          type: 'lead.created',
          filters: [
            { field: 'status', op: 'eq', value: 'lost' },
            { field: 'salary', op: 'exists' },
            { field: 'source', op: 'in', value: 'form' },
          ],
        },
        entryStepId: null,
        steps: [],
      },
      new Set(),
    )
    expect(issues).toEqual([
      { path: 'trigger.filters[0].value', code: 'UNKNOWN_OPTION' },
      { path: 'trigger.filters[1].field', code: 'UNKNOWN_FIELD' },
      { path: 'trigger.filters[2].value', code: 'INVALID' },
    ])
  })

  it('runs action config validation and subject checks through the registry', () => {
    const registry = new ActionRegistry().register(recorder().handler)
    const definition = linear()
    expect(validateWorkflow(definition, registry)).toEqual([])
    const broken: WorkflowDefinition = {
      ...definition,
      steps: definition.steps.map((step) =>
        step.id === 'a' && step.kind === 'action'
          ? { ...step, action: { ...step.action, config: {} } }
          : step,
      ),
    }
    expect(validateWorkflow(broken, registry)).toEqual([
      { path: 'steps[0].action.config.label', code: 'REQUIRED' },
    ])
  })

  it('evaluates conditions with null for missing fields', () => {
    const data = { status: 'new', source: 'form', note: 'Нужен СРОЧНО счёт', score: 7 }
    expect(evaluateConditions([], data)).toBe(true)
    expect(evaluateConditions([{ field: 'note', op: 'contains', value: 'срочно' }], data)).toBe(
      true,
    )
    expect(evaluateConditions([{ field: 'missing', op: 'not_exists' }], data)).toBe(true)
    expect(evaluateConditions([{ field: 'status', op: 'in', value: ['new', 'spam'] }], data)).toBe(
      true,
    )
    expect(evaluateConditions([{ field: 'score', op: 'gt', value: 7 }], data)).toBe(false)
  })

  it('moves a delay into the next working window in the workspace timezone', () => {
    // Friday 2026-10-23 20:00 Moscow → Monday 09:00 Moscow (06:00Z).
    const at = nextWindowStart(new Date('2026-10-23T17:00:00.000Z'), {
      days: [1, 2, 3, 4, 5],
      from: '09:00',
      to: '18:00',
      timezone: 'Europe/Moscow',
    })
    expect(at.toISOString()).toBe('2026-10-26T06:00:00.000Z')
  })
})

describe('workflow engine', () => {
  it('starts one run per event, waits on a delay and records every step', async () => {
    const { handler, calls } = recorder()
    const { engine, store, advanceClock } = setup(linear(), [handler])
    expect(await engine.dispatch(event())).toHaveLength(1)
    expect(await engine.dispatch(event())).toHaveLength(0)
    await engine.tick()
    const [run] = [...store.runs.values()]
    expect(run).toMatchObject({ status: 'waiting', waitingFor: 'delay', currentStepId: 'wait' })
    expect(calls).toEqual([{ label: 'first' }])

    advanceClock(1800)
    expect(await engine.tick()).toBe(0)
    advanceClock(1800)
    await engine.tick()
    expect(store.runs.get(run!.id)).toMatchObject({ status: 'succeeded', currentStepId: null })
    expect(calls).toEqual([{ label: 'first' }, { label: 'second' }])
    expect(store.steps.map((step) => [step.stepId, step.status])).toEqual([
      ['a', 'succeeded'],
      ['wait', 'waiting'],
      ['wait', 'succeeded'],
      ['b', 'succeeded'],
    ])
  })

  it('skips events that do not pass the trigger filters or come from the same workflow', async () => {
    const { engine } = setup(linear(), [recorder().handler])
    expect(await engine.dispatch(event({ data: { source: 'manual' } }))).toEqual([])
    expect(
      await engine.dispatch(event({ id: 'evt_2', origin: 'workflow', causedByWorkflowId: 'wf_1' })),
    ).toEqual([])
    expect(await engine.dispatch(event({ id: 'evt_3', depth: 5 }))).toEqual([])
  })

  it('takes the first matching branch on current record data', async () => {
    const yes = recorder('test.yes')
    const no = recorder('test.no')
    const definition: WorkflowDefinition = {
      trigger: { type: 'lead.created', filters: [] },
      entryStepId: 'split',
      steps: [
        {
          id: 'split',
          kind: 'branch',
          branches: [{ conditions: [{ field: 'status', op: 'eq', value: 'accepted' }], next: 'y' }],
          otherwise: 'n',
        },
        {
          id: 'y',
          kind: 'action',
          action: { type: 'test.yes', config: { label: 'y' } },
          next: null,
        },
        {
          id: 'n',
          kind: 'action',
          action: { type: 'test.no', config: { label: 'n' } },
          next: null,
        },
      ],
    }
    // The event said "new", but the lead was accepted since: the branch reads the lead now.
    const { engine } = setup(definition, [yes.handler, no.handler], { status: 'accepted' })
    await engine.dispatch(event())
    await engine.tick()
    expect(yes.calls).toHaveLength(1)
    expect(no.calls).toHaveLength(0)
  })

  it('retries a retryable failure with backoff, then fails with the reason', async () => {
    const failing = recorder('test.record', () => {
      throw new ActionError('UPSTREAM_TIMEOUT', true, 'Timed out')
    })
    const { engine, store, advanceClock } = setup(linear(), [failing.handler])
    await engine.dispatch(event())
    await engine.tick()
    const id = [...store.runs.keys()][0]!
    expect(store.runs.get(id)).toMatchObject({ status: 'waiting', waitingFor: 'retry', attempt: 2 })
    advanceClock(60)
    await engine.tick()
    expect(store.runs.get(id)).toMatchObject({ status: 'waiting', attempt: 3 })
    advanceClock(300)
    await engine.tick()
    expect(store.runs.get(id)).toMatchObject({
      status: 'failed',
      error: { code: 'UPSTREAM_TIMEOUT', retryable: true },
    })
    expect(store.steps.map((step) => step.attempt)).toEqual([1, 2, 3])

    // A manual retry is a new attempt of the same step.
    const failed = store.runs.get(id)!
    await engine.retry(failed)
    expect(store.runs.get(id)).toMatchObject({ status: 'waiting', waitingFor: 'retry', attempt: 4 })
  })

  it('fails at once on a permanent error and cancels when the record is gone', async () => {
    const permanent = recorder('test.record', () => {
      throw new ActionError('NOT_ALLOWED', false)
    })
    const first = setup(linear(), [permanent.handler])
    await first.engine.dispatch(event())
    await first.engine.tick()
    expect([...first.store.runs.values()][0]).toMatchObject({
      status: 'failed',
      error: { code: 'NOT_ALLOWED' },
    })

    const gone = setup(linear(), [recorder().handler], null)
    await gone.engine.dispatch(event())
    await gone.engine.tick()
    expect([...gone.store.runs.values()][0]).toMatchObject({
      status: 'cancelled',
      error: { code: 'SUBJECT_GONE' },
    })
  })

  it('keeps following the definition the run started with after an edit', async () => {
    const { handler, calls } = recorder()
    const { engine, store, workflow, advanceClock } = setup(linear(), [handler])
    await engine.dispatch(event())
    await engine.tick()
    store.workflows.set(workflow.id, {
      ...workflow,
      version: 2,
      definition: { ...workflow.definition, steps: workflow.definition.steps.slice(0, 1) },
    })
    advanceClock(3600)
    await engine.tick()
    expect(calls.map((call) => call['label'])).toEqual(['first', 'second'])
  })

  it('previews a path without executing anything', async () => {
    const { handler, calls } = recorder()
    const { engine, store } = setup(linear(), [handler])
    const preview = await engine.preview(linear(), event())
    expect(preview.matchesTrigger).toBe(true)
    expect(preview.steps.map((step) => step.outcome)).toEqual([
      'would_run',
      'would_wait',
      'would_run',
      'end',
    ])
    expect(preview.steps[0]?.detail).toEqual({ action: 'test.record', label: 'first' })
    expect(calls).toEqual([])
    expect(store.runs.size).toBe(0)
  })

  it('cancels a waiting run with a reason', async () => {
    const { engine, store } = setup(linear(), [recorder().handler])
    await engine.dispatch(event())
    await engine.tick()
    const run = [...store.runs.values()][0]!
    const cancelled = await engine.cancel(run, 'WORKFLOW_DISABLED', 'Workflow switched off')
    expect(cancelled).toMatchObject({ status: 'cancelled', error: { code: 'WORKFLOW_DISABLED' } })
  })
})
