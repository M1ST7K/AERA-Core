import { describe, expect, it } from 'vitest'

import {
  emptyNativeRecordsState,
  NativeRecordFailure,
  nativeRecordCounts,
  reduceNativeRecords,
  type NativeCommand,
  type NativeCommandContext,
  type NativeRecordLimits,
  type NativeRecordsState,
} from './native-records'

let seq = 0
const ctx = (limits: NativeRecordLimits | null): NativeCommandContext => ({
  now: '2026-11-14T10:00:00.000Z',
  actorId: 'usr_1',
  origin: 'user',
  confirmed: false,
  correlationId: null,
  idempotencyKey: null,
  route: 'test',
  bodyHash: 'h',
  activeMemberIds: ['usr_1'],
  allocateId: (prefix) => `${prefix}_${(seq += 1)}`,
  limits,
})

const run = (
  state: NativeRecordsState,
  command: NativeCommand,
  limits: NativeRecordLimits | null,
) => reduceNativeRecords(state, command, ctx(limits))

function code(fn: () => unknown): string | null {
  try {
    fn()
    return null
  } catch (error) {
    return error instanceof NativeRecordFailure ? `${error.kind}:${error.code}` : 'other'
  }
}

describe('plan record limits', () => {
  it('stops new contacts at the limit, counts companies too, and leaves old records editable', () => {
    const limits = { contacts: 2, openDeals: 10 }
    let state = emptyNativeRecordsState()
    state = run(
      state,
      { type: 'create', object: 'contact', body: { displayName: 'Анна' } },
      limits,
    ).state
    state = run(
      state,
      { type: 'create', object: 'company', body: { name: 'Ромашка' } },
      limits,
    ).state
    expect(nativeRecordCounts(state).contacts).toBe(2)
    expect(
      code(() =>
        run(state, { type: 'create', object: 'contact', body: { displayName: 'Олег' } }, limits),
      ),
    ).toBe('limit:PLAN_LIMIT_CONTACTS')
    // Without limits (2026-10 list) nothing is refused.
    expect(
      code(() =>
        run(state, { type: 'create', object: 'contact', body: { displayName: 'Олег' } }, null),
      ),
    ).toBeNull()
    const anna = state.contacts[0]!
    expect(
      code(() =>
        run(
          state,
          {
            type: 'update',
            object: 'contact',
            id: anna.id,
            body: { displayName: 'Анна Ли', version: anna.version },
          },
          { contacts: 1, openDeals: 10 },
        ),
      ),
    ).toBeNull()
  })

  it('Free allows one pipeline: a second is refused, the first stays', () => {
    const limits = { contacts: 1_000, openDeals: 100, pipelines: 1 }
    let state = emptyNativeRecordsState()
    state = run(
      state,
      {
        type: 'create',
        object: 'pipeline',
        body: { name: 'Продажи', stages: [{ name: 'Новая' }] },
      },
      limits,
    ).state
    expect(nativeRecordCounts(state).pipelines).toBe(1)
    expect(
      code(() => run(state, { type: 'create', object: 'pipeline', body: { name: 'Ещё' } }, limits)),
    ).toBe('limit:PLAN_LIMIT_PIPELINES')
    expect(
      code(() => run(state, { type: 'create', object: 'pipeline', body: { name: 'Ещё' } }, null)),
    ).toBeNull()
  })
})
