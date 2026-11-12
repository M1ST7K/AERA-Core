import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import * as s from './schema'
import {
  DrizzleOutreachStore,
  MemoryOutreachStore,
  type OutreachEnrollment,
  type OutreachSequence,
  type OutreachStore,
} from './sequence-store'

const at = '2026-11-11T10:00:00.000Z'
const sequence: OutreachSequence = {
  id: 'seq_1',
  workspaceId: 'ws_seq',
  name: 'После демо',
  status: 'active',
  steps: [
    { id: 'st_1', kind: 'email', delayDays: 0, subject: 'Спасибо за встречу', body: 'Привет' },
    { id: 'st_2', kind: 'task', delayDays: 3, subject: null, body: 'Позвонить' },
  ],
  stopOnReply: true,
  stopOnMeeting: true,
  sendWindow: { days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' },
  createdBy: 'usr_a',
  createdAt: at,
  updatedAt: at,
}
const enrollment = (over: Partial<OutreachEnrollment>): OutreachEnrollment => ({
  id: 'enr_1',
  workspaceId: 'ws_seq',
  sequenceId: 'seq_1',
  contactId: 'ct_1',
  dealId: null,
  email: 'anna@example.ru',
  senderUserId: 'usr_a',
  status: 'active',
  stopReason: null,
  nextStep: 0,
  nextAt: '2026-11-11T09:00:00.000Z',
  threadMessageId: null,
  threadSubject: null,
  lastError: null,
  createdAt: at,
  updatedAt: at,
  ...over,
})

async function contract(store: OutreachStore) {
  await store.saveSequence(sequence)
  await store.saveSequence({ ...sequence, name: 'После демо 2', updatedAt: at })
  expect(await store.getSequence('ws_seq', 'seq_1')).toMatchObject({
    name: 'После демо 2',
    steps: [{ id: 'st_1' }, { id: 'st_2', delayDays: 3 }],
    sendWindow: { from: '09:00' },
  })
  expect(await store.getSequence('ws_other', 'seq_1')).toBeNull()
  expect(await store.listSequences('ws_seq')).toHaveLength(1)

  await store.saveEnrollment(enrollment({}))
  await store.saveEnrollment(
    enrollment({ id: 'enr_2', contactId: 'ct_2', nextAt: '2026-11-12T09:00:00.000Z' }),
  )
  expect((await store.dueEnrollments(at, 10)).map((row) => row.id)).toEqual(['enr_1'])
  expect((await store.activeEnrollment('ws_seq', 'seq_1', 'ct_1'))?.id).toBe('enr_1')
  expect(await store.listEnrollments('ws_seq', { contactId: 'ct_2', limit: 10 })).toHaveLength(1)
  await store.saveEnrollment(enrollment({ status: 'stopped', stopReason: 'replied', nextAt: null }))
  expect(await store.activeEnrollment('ws_seq', 'seq_1', 'ct_1')).toBeNull()
  expect(await store.dueEnrollments(at, 10)).toHaveLength(0)

  const run = {
    id: 'run_1',
    workspaceId: 'ws_seq',
    sequenceId: 'seq_1',
    enrollmentId: 'enr_1',
    stepId: 'st_1',
    kind: 'email' as const,
    status: 'pending' as const,
    senderUserId: 'usr_a',
    mailMessageId: null,
    taskId: null,
    error: null,
    at,
  }
  expect(await store.recordRun(run)).toBe(true)
  expect(await store.recordRun({ ...run, id: 'run_2' })).toBe(false)
  expect(await store.countSent('usr_a', '2026-11-11T00:00:00.000Z')).toBe(0)
  await store.finishRun('run_1', {
    status: 'sent',
    mailMessageId: 'mlm_1',
    taskId: null,
    error: null,
  })
  expect(await store.countSent('usr_a', '2026-11-11T00:00:00.000Z')).toBe(1)
  expect(await store.countSent('usr_a', '2026-11-12T00:00:00.000Z')).toBe(0)
  expect(await store.listRuns('ws_seq', 'seq_1')).toMatchObject([
    { id: 'run_1', status: 'sent', mailMessageId: 'mlm_1' },
  ])
}

describe('outreach store', () => {
  it('memory', async () => {
    await contract(new MemoryOutreachStore())
  })
  it('postgres', async () => {
    const pg = await createPgliteDb()
    try {
      await pg.db.insert(s.workspaces).values({
        id: 'ws_seq',
        name: 'Seq',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru',
      })
      await contract(new DrizzleOutreachStore(pg.db as never))
    } finally {
      await pg.close()
    }
  })
})
