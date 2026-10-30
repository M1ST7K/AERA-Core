import { createPgliteDb, type PgliteDb } from '@aera/db'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  CallAnalysisStore,
  callRecordingQueue,
  startCallAnalysisScheduler,
  type CloudRuCallAi,
  type RecordingDownloader,
} from './call-analysis'

const NOW = new Date('2026-10-30T12:00:00.000Z')
let pg: { db: PgliteDb; close: () => Promise<void> }
let store: CallAnalysisStore
const analysis = {
  legalBasis: 'consent' as const,
  retentionDays: 30,
  noticeConfirmedAt: NOW.toISOString(),
}

const ai = {
  transcribe: async () => ({ text: 'Хотим купить', language: 'ru', segments: [] }),
  analyze: async () => ({
    summary: 'Клиент готов купить',
    outcome: 'follow_up' as const,
    leadClass: 'hot' as const,
    objections: [],
    nextStep: { text: 'Отправить счёт', evidence: null },
    risks: [],
  }),
} as unknown as CloudRuCallAi

const audio: RecordingDownloader = async () => ({
  status: 200,
  contentType: 'audio/mpeg',
  bytes: new Uint8Array([1, 2, 3]),
})

async function drain(download: RecordingDownloader, at = NOW) {
  const worker = startCallAnalysisScheduler({ store, ai, download, now: () => at, intervalMs: 1e9 })
  await worker.stop()
  for (let i = 0; i < 3; i += 1) await worker.sweep()
}

beforeAll(async () => {
  pg = await createPgliteDb()
  store = new CallAnalysisStore(pg.db)
  await pg.db.execute(
    sql`insert into workspaces (id, name, base_currency, timezone, locale) values ('ws_calls', 'C', 'RUB', 'UTC', 'ru-RU')`,
  )
  await pg.db.execute(
    sql`insert into users (id, email, display_name, created_at) values ('user_owner', 'o@aera.invalid', 'O', ${NOW.toISOString()})`,
  )
})
afterAll(async () => {
  await pg.close()
})
beforeEach(async () => {
  await pg.db.execute(sql`delete from call_analysis_jobs`)
})

const queue = (input: Partial<Parameters<ReturnType<typeof callRecordingQueue>['queue']>[0]>) =>
  callRecordingQueue(store).queue({
    workspaceId: 'ws_calls',
    ownerUserId: 'user_owner',
    externalCallId: 'pbx-1',
    recordingUrl: 'https://pbx.example/rec/1.mp3',
    dealId: 'deal_1',
    analysis,
    now: NOW,
    ...input,
  })

describe('recordings from telephony', () => {
  it('queues a link once, downloads it, transcribes and analyses it for the deal card', async () => {
    expect(await queue({})).toBe('queued')
    expect(await queue({})).toBe('duplicate')
    await drain(audio)
    const [row] = await store.list('ws_calls', { dealId: 'deal_1' })
    expect(row).toMatchObject({
      state: 'succeeded',
      deal_id: 'deal_1',
      recording_url: null,
      recording_size: 3,
      mime_type: 'audio/mpeg',
      file_name: '1.mp3',
      legal_basis: 'consent',
      retention_days: 30,
    })
    expect(row!.recording_bytes).toBeNull()
    expect(row!.analysis).toMatchObject({ leadClass: 'hot' })
    expect(await store.list('ws_calls', { dealId: 'deal_other' })).toEqual([])

    const stats = await store.stats(
      'ws_calls',
      new Date(NOW.getTime() - 86_400_000),
      new Date(NOW.getTime() + 1),
    )
    expect(stats).toMatchObject({
      received: 1,
      analyzed: 1,
      failed: 0,
      queued: 0,
      withNextStep: 1,
      leadClasses: { hot: 1, warm: 0, cold: 0, not_a_lead: 0, unknown: 0 },
      outcomes: { follow_up: 1, won: 0, lost: 0, unknown: 0 },
    })
  })

  it('counts an analysis finished in the window even when the recording arrived before it', async () => {
    await queue({})
    await drain(audio)
    await pg.db.execute(
      sql`update call_analysis_jobs set created_at = ${new Date(NOW.getTime() - 3 * 86_400_000).toISOString()}`,
    )
    const stats = await store.stats(
      'ws_calls',
      new Date(NOW.getTime() - 86_400_000),
      new Date(NOW.getTime() + 1),
    )
    expect(stats).toMatchObject({ received: 0, analyzed: 1, queued: 0, withNextStep: 1 })
    expect(stats.leadClasses.hot).toBe(1)
  })

  it('names and types the file by the address it was finally served from', async () => {
    await queue({ recordingUrl: 'https://pbx.example/download?id=7' })
    await drain(async () => ({
      status: 200,
      contentType: 'application/octet-stream',
      bytes: new Uint8Array([1]),
      url: new URL('https://cdn.example/calls/7.mp3'),
    }))
    expect((await store.list('ws_calls'))[0]).toMatchObject({
      state: 'succeeded',
      mime_type: 'audio/mpeg',
      file_name: '7.mp3',
    })

    // A name that is not UTF-8 (a Windows-1251 PBX) is kept as sent instead of failing the job.
    await pg.db.execute(sql`delete from call_analysis_jobs`)
    await queue({ externalCallId: 'cp1251', recordingUrl: 'https://pbx.example/%C0%E1.mp3' })
    await drain(audio)
    expect((await store.list('ws_calls'))[0]).toMatchObject({
      state: 'succeeded',
      file_name: '%C0%E1.mp3',
    })
  })

  it('rejects unsafe or malformed input before it is stored', async () => {
    expect(await queue({ recordingUrl: 'javascript:alert(1)' })).toBe('invalid')
    expect(await queue({ recordingUrl: 'not a url' })).toBe('invalid')
    expect(await queue({ dealId: 'bad id with spaces' })).toBe('invalid')
    expect(await queue({ externalCallId: '' })).toBe('invalid')
    expect(await store.list('ws_calls')).toEqual([])
  })

  it('fails for good on a missing or non-audio file and retries a server error', async () => {
    await queue({ externalCallId: 'gone' })
    await drain(async () => ({ status: 404, contentType: null, bytes: new Uint8Array() }))
    expect((await store.list('ws_calls'))[0]).toMatchObject({
      state: 'failed',
      error_code: 'DOWNLOAD_HTTP_404',
      recording_url: null,
    })

    await pg.db.execute(sql`delete from call_analysis_jobs`)
    await queue({ externalCallId: 'html' })
    await drain(async () => ({ status: 200, contentType: 'text/html', bytes: new Uint8Array([1]) }))
    expect((await store.list('ws_calls'))[0]).toMatchObject({
      state: 'failed',
      error_code: 'DOWNLOAD_NOT_AUDIO',
    })

    await pg.db.execute(sql`delete from call_analysis_jobs`)
    await queue({ externalCallId: 'busy' })
    await drain(async () => ({ status: 503, contentType: null, bytes: new Uint8Array() }))
    expect((await store.list('ws_calls'))[0]).toMatchObject({
      state: 'recording_pending',
      error_code: 'DOWNLOAD_RETRYABLE',
      attempts: 1,
    })
  })
})
