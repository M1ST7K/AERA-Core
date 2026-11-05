import type { AuthService } from '@aera/auth'
import type { AeraDatabase } from '@aera/db'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import type { CallAnalysisStore } from './call-analysis'
import type { Env } from './http'
import { registerMangoCallAnalysisRoutes } from './mango-call-analysis'
import { mangoSign, parseMangoRecordingRef } from './mango-office'

const credentials = { apiKey: 'mango-api-key', apiSalt: 'mango-api-salt' }
type PendingJob = {
  id: string
  externalCallId: string
  recordingUrl: string
  dealId: string | null
  legalBasis: string
  retentionDays: number
}

function signedBody(recordingId = 'recording-secret-id') {
  const json = JSON.stringify({
    entry_id: 'entry-42',
    product_id: 100,
    user_id: 200,
    timestamp: 1793462400,
    recording_id: recordingId,
  })
  return new URLSearchParams({
    vpbx_api_key: credentials.apiKey,
    sign: mangoSign(credentials.apiKey, json, credentials.apiSalt),
    json,
  }).toString()
}

function runtimeFor(repo: Record<string, unknown>): IntegrationRuntime {
  return {
    store: {
      forWorkspace: vi.fn(async (workspaceId: string) => {
        if (workspaceId !== 'ws_1') throw new Error('WORKSPACE_NOT_FOUND')
        return repo
      }),
    },
    vault: {
      get: vi.fn(async () => credentials),
    },
  } as unknown as IntegrationRuntime
}

function register(input?: {
  repo?: Record<string, unknown>
  callAnalysis?: { insertPending: ReturnType<typeof vi.fn> }
}) {
  const appendAudit = vi.fn(async () => undefined)
  const repo =
    input?.repo ??
    ({
      getConnection: vi.fn(async () => ({
        id: 'conn_mango',
        providerKey: 'mango-office',
        health: { status: 'healthy' },
      })),
      appendAudit,
    } as const)
  const insertPending =
    input?.callAnalysis?.insertPending ?? vi.fn(async (job: PendingJob) => ({ id: job.id }))
  const db = {
    execute: vi.fn(async () => ({
      rows: [
        {
          owner_user_id: 'user_owner',
          recording_analysis: {
            legalBasis: 'consent',
            retentionDays: 30,
            noticeConfirmedAt: '2026-10-31T10:00:00.000Z',
          },
        },
      ],
    })),
  } as unknown as AeraDatabase
  const app = new Hono<Env>()
  registerMangoCallAnalysisRoutes(app, {
    auth: {} as AuthService,
    runtime: runtimeFor(repo),
    db,
    callAnalysis: { insertPending } as unknown as CallAnalysisStore,
    now: () => new Date('2026-10-31T12:00:00.000Z'),
  })
  return { app, appendAudit, insertPending }
}

describe('MANGO OFFICE call-analysis route boundary', () => {
  it('returns a neutral 404 for an unknown workspace instead of leaking an internal error', async () => {
    const { app } = register()
    const response = await app.request('/webhooks/mango/ws_missing/conn_mango', {
      method: 'POST',
      body: signedBody(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ accepted: false })
  })

  it('verifies the provider signature and queues only an opaque tenant-bound recording reference', async () => {
    const { app, appendAudit, insertPending } = register()
    const recordingId = 'provider-recording-id-that-must-not-be-an-external-id'
    const response = await app.request('/webhooks/mango/ws_1/conn_mango', {
      method: 'POST',
      body: signedBody(recordingId),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })

    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ accepted: true, queued: true, duplicate: false })
    expect(insertPending).toHaveBeenCalledTimes(1)
    const job = insertPending.mock.calls[0]?.[0] as PendingJob
    expect(job.externalCallId).toMatch(/^mango:[a-f0-9]{64}$/)
    expect(job.externalCallId).not.toContain(recordingId)
    expect(job.recordingUrl).not.toContain(credentials.apiKey)
    expect(job.recordingUrl).not.toContain(credentials.apiSalt)
    expect(parseMangoRecordingRef(job.recordingUrl)).toEqual({
      workspaceId: 'ws_1',
      connectionId: 'conn_mango',
      recordingId,
    })
    expect(job.dealId).toBeNull()
    expect(job.legalBasis).toBe('consent')
    expect(job.retentionDays).toBe(30)
    expect(appendAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'integration:mango-office',
        action: 'call_analysis_created',
        details: expect.objectContaining({
          providerKey: 'mango-office',
          connectionId: 'conn_mango',
        }),
      }),
    )
  })

  it('rejects a forged signature before queuing a job', async () => {
    const { app, insertPending } = register()
    const body = new URLSearchParams({
      vpbx_api_key: credentials.apiKey,
      sign: '0'.repeat(64),
      json: JSON.stringify({ entry_id: 'entry', user_id: 1, recording_id: 'recording' }),
    }).toString()
    const response = await app.request('/webhooks/mango/ws_1/conn_mango', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })
    expect(response.status).toBe(401)
    expect(insertPending).not.toHaveBeenCalled()
  })
})

describe('MANGO OFFICE summary route', () => {
  it('accepts /events/summary and logs the call once per entry', async () => {
    const rows = new Map<string, Record<string, unknown>>()
    const runSales = vi.fn(async (fn: (writer: unknown, audit: unknown) => Promise<unknown>) =>
      fn(
        {
          get: async (id: string) => rows.get(id) ?? null,
          insert: async (row: Record<string, unknown>) => void rows.set(row['id'] as string, row),
          replace: async (row: Record<string, unknown>) => void rows.set(row['id'] as string, row),
          query: async () => ({ items: [], nextCursor: null }),
        },
        async () => undefined,
      ),
    )
    const { app, insertPending } = register({
      repo: {
        getConnection: vi.fn(async () => ({
          id: 'conn_mango',
          providerKey: 'mango-office',
          health: { status: 'healthy' },
        })),
        appendAudit: vi.fn(async () => undefined),
        runSales,
      },
    })
    const json = JSON.stringify({
      entry_id: 'entry-summary',
      call_direction: 1,
      from: { number: '+7 912 345-67-89' },
      to: { extension: '101' },
      create_time: 1793872800,
      talk_time: 0,
      end_time: 1793872830,
      entry_result: 0,
    })
    const body = new URLSearchParams({
      vpbx_api_key: credentials.apiKey,
      sign: mangoSign(credentials.apiKey, json, credentials.apiSalt),
      json,
    }).toString()
    const post = () =>
      app.request('/webhooks/mango/ws_1/conn_mango/events/summary', {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      })

    const first = await post()
    expect(first.status).toBe(202)
    expect(await first.json()).toEqual({ accepted: true, logged: true, duplicate: false })
    const again = await post()
    expect(await again.json()).toEqual({ accepted: true, logged: false, duplicate: true })
    expect(insertPending).not.toHaveBeenCalled()

    const calls = [...rows.values()].filter((row) => row['kind'] === 'call')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      direction: 'inbound',
      outcome: 'missed',
      phoneKey: '79123456789',
      subjectType: 'telephony_call',
    })
  })
})
