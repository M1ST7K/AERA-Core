import { describe, expect, it } from 'vitest'

import {
  emptyNativeRecordsState,
  nativeFunnel,
  reduceNativeRecords,
  type NativeCommand,
  type NativeCommandContext,
  type NativeRecordsState,
} from './native-records'

let seq = 0
const ctx = (minute: number): NativeCommandContext => ({
  now: `2026-11-13T10:${String(minute).padStart(2, '0')}:00.000Z`,
  actorId: 'usr_1',
  origin: 'user',
  confirmed: false,
  correlationId: null,
  idempotencyKey: null,
  route: 'test',
  bodyHash: 'h',
  activeMemberIds: ['usr_1'],
  allocateId: (prefix) => `${prefix}_${(seq += 1)}`,
})

function run(state: NativeRecordsState, command: NativeCommand, minute = 0) {
  return reduceNativeRecords(state, command, ctx(minute))
}

const QUERY = { pipelineId: null, from: null, to: null, ownerId: null, source: null }

describe('import from amoCRM creates won and lost stages from the file', () => {
  it('turns «Успешно реализовано» and «Закрыто и не реализовано» into outcomes, so the funnel has a win rate', () => {
    const rows = [
      ['Поставка', 'Первичный контакт'],
      ['Сайт', 'Переговоры'],
      ['Аудит', 'Успешно реализовано'],
      ['Реклама', 'Закрыто и не реализовано'],
      ['Логотип', 'Неуспешно'],
    ].map(([name, stage]) => ({ name: name!, stage: stage! }))
    const { state } = run(emptyNativeRecordsState(), {
      type: 'import',
      object: 'deal',
      rows,
      dryRun: false,
    })
    const kinds = state.stages
      .slice()
      .sort((a, b) => a.position - b.position)
      .map((stage) => [stage.name, stage.kind])
    expect(kinds).toEqual([
      ['Первичный контакт', 'open'],
      ['Переговоры', 'open'],
      ['Успешно реализовано', 'won'],
      ['Закрыто и не реализовано', 'lost'],
      ['Неуспешно', 'lost'],
    ])
    const [funnel] = nativeFunnel(state, QUERY).pipelines
    expect(funnel).toMatchObject({
      entered: 5,
      winRate: 0.3333,
      won: { count: 1 },
      lost: { count: 2 },
    })
  })

  it('adds the won and lost stages when the file has none', () => {
    const { state } = run(emptyNativeRecordsState(), {
      type: 'import',
      object: 'deal',
      rows: [{ name: 'Поставка', stage: 'Новая' }],
      dryRun: false,
    })
    expect(state.stages.map((stage) => [stage.name, stage.kind])).toEqual([
      ['Новая', 'open'],
      ['Успешно', 'won'],
      ['Закрыто и не реализовано', 'lost'],
    ])
  })
})
