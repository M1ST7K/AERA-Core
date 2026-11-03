import type { AuthSessionDto } from '@aera/contracts'
import { createPgliteDb, type PgliteDb } from '@aera/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'
import { CallAnalysisStore } from './call-analysis'
import { renderReport, resolveReportSlice } from './report-subscriptions'

const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: Buffer.alloc(32, 7).toString('base64'),
  corsOrigins: [],
  auth: { provider: 'password', registrationOpen: true },
  restEgress: { allowlist: [] },
}
const NOW = new Date('2026-10-30T16:00:00.000Z')
const WS = 'ws_calls_hook'
let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>
let token: string
let ownerId: string
let seq = 0

// Response bodies are asserted field by field; the test does not restate every DTO type.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const sales = async (body: Record<string, unknown>) => {
  seq += 1
  const response = await api.app.request(`/v1/workspaces/${WS}/sales-operations`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': `hook-test-${seq}`,
    },
    body: JSON.stringify({ origin: 'user', confirm: true, ...body }),
  })
  return { status: response.status, body: (await response.json()) as Json }
}
const event = async (secret: string, body: Record<string, unknown>) => {
  const response = await api.app.request(`/v1/workspaces/${WS}/sales-operations/provider-events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-aera-sales-token': secret },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as Json }
}
const callJobs = () => new CallAnalysisStore(pg.db).list(WS)
const call = (externalCallId: string) => ({
  type: 'call',
  direction: 'inbound',
  outcome: 'answered',
  durationSeconds: 60,
  subjectType: 'deal',
  subjectId: 'deal_7',
  occurredAt: NOW.toISOString(),
  phone: '+7 912 345 67 89',
  recordingUrl: `https://pbx.example/records/${externalCallId}.mp3`,
  externalCallId,
  dealId: 'deal_7',
  ownerUserId: ownerId,
})

beforeAll(async () => {
  pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, {
    database: pg,
    scrypt: { N: 2 ** 10, r: 8, p: 1 },
    now: () => NOW,
  })
  const credentials = { email: 'calls@example.com', password: 'long enough password' }
  await api.app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...credentials, displayName: 'C' }),
  })
  const login = await api.app.request('/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(credentials),
  })
  const session = (await login.json()) as AuthSessionDto
  token = session.accessToken
  ownerId = session.user.id
  await api.runtime.store.createOwnedWorkspace(
    {
      id: WS,
      name: 'Calls',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
    } as never,
    session.user.id,
  )
})
afterAll(async () => {
  await api.close()
})

describe('telephony recordings', () => {
  it('logs the call but analyses its recording only after the owner switches it on', async () => {
    const saved = await sales({ action: 'save_telephony', displayName: 'АТС' })
    expect(saved.status).toBe(200)
    const secret = saved.body['telephonyToken'] as string

    const before = await event(secret, call('pbx-1'))
    expect(before.status).toBe(200)
    expect(before.body['recording']).toBe('off')
    expect(await callJobs()).toEqual([])

    expect(
      (
        await sales({
          action: 'save_recording_analysis',
          recordingAnalysis: { legalBasis: 'consent', retentionDays: 14 },
        })
      ).status,
    ).toBe(400)
    const on = await sales({
      action: 'save_recording_analysis',
      recordingAnalysis: { legalBasis: 'consent', retentionDays: 14, noticeConfirmed: true },
    })
    expect(on.status).toBe(200)

    const after = await event(secret, call('pbx-2'))
    expect(after.body['recording']).toBe('queued')
    expect((await event(secret, call('pbx-2'))).body['recording']).toBe('duplicate')
    const jobs = await callJobs()
    expect(jobs.find((row) => row.external_call_id === 'pbx-2')).toMatchObject({
      deal_id: 'deal_7',
      state: 'recording_pending',
      legal_basis: 'consent',
      retention_days: 14,
      recording_url: 'https://pbx.example/records/pbx-2.mp3',
    })
    const voicemail = await event(secret, { ...call('pbx-vm'), outcome: 'voicemail' })
    expect(voicemail.body['recording']).toBe('queued')
    expect((await callJobs()).find((row) => row.external_call_id === 'pbx-vm')).toMatchObject({
      state: 'empty',
      empty_reason: 'voicemail',
      analysis: null,
      transcript: null,
    })
    // The token still works: switching analysis on did not rotate it.
    expect((await event(secret, call('pbx-3'))).status).toBe(200)

    const off = await sales({ action: 'save_recording_analysis', recordingAnalysis: null })
    expect(off.status).toBe(200)
    expect((await event(secret, call('pbx-4'))).body['recording']).toBe('off')
  })

  it('offers call analysis as a report slice and reports only counts', async () => {
    const repo = await api.runtime.store.forWorkspace(WS)
    const deps = {
      callStats: async () => ({
        from: NOW.toISOString(),
        to: NOW.toISOString(),
        received: 5,
        analyzed: 4,
        failed: 1,
        queued: 0,
        outcomes: { won: 1, lost: 1, follow_up: 2, unknown: 0 },
        leadClasses: { hot: 2, warm: 1, cold: 1, not_a_lead: 0, unknown: 0 },
        withNextStep: 3,
        empty: 1,
        emptyShare: 0.2,
      }),
      now: () => NOW,
    }
    expect(await resolveReportSlice({}, repo, 'call_analysis', 'calls', 'u')).toEqual({
      ok: false,
      reason: 'SLICE_UNSUPPORTED',
    })
    const slice = await resolveReportSlice(deps, repo, 'call_analysis', 'calls', 'u')
    expect(slice).toMatchObject({ ok: true, id: 'calls' })
    const subscription = {
      id: 'sub',
      workspaceId: WS,
      ownerUserId: 'u',
      name: 'Вечерний отчёт',
      frequency: 'daily',
      localTime: '19:00',
      timezone: 'Europe/Moscow',
      weekday: null,
      dayOfMonth: null,
    } as never
    const { text } = await renderReport(
      deps,
      repo,
      subscription,
      slice as never,
      NOW.toISOString(),
      'ru',
    )
    expect(text).toContain('Разобрано звонков: <b>4</b>')
    expect(text).toContain('горячие 2')
    expect(text).toContain('Со следующим шагом: 3')
    expect(text).toContain('Не удалось разобрать: 1')
    expect(text).toContain('Доля пустых до распознавания: 20% (1)')

    // A period where every finished analysis failed is not an empty period.
    const failedOnly = {
      ...deps,
      callStats: async () => ({
        ...(await deps.callStats()),
        received: 0,
        analyzed: 0,
        failed: 2,
      }),
    }
    const { text: failedText } = await renderReport(
      failedOnly,
      repo,
      subscription,
      slice as never,
      NOW.toISOString(),
      'ru',
    )
    expect(failedText).not.toContain('звонков на разбор не было')
    expect(failedText).toContain('Не удалось разобрать: 2')
  })
})
