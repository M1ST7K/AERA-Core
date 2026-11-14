import { createPgliteDb, DrizzleAiSpendStore, type PgliteDb } from '@aera/db'
import {
  aiRequestUsage,
  FREE_AI_USAGE_PERIOD,
  type AiRequestMeter,
  type AiRequestUsage,
  type Workspace,
} from '@aera/domain'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  aiQuotaSignals,
  aiQuotaTelegramAlerts,
  aiUnitPricesFromEnv,
  operatorUserIdsFromEnv,
  registerAiUsageRoutes,
} from './ai-spend'
import {
  CallAnalysisStore,
  startCallAnalysisScheduler,
  type CloudRuCallAi,
  type RecordingDownloader,
} from './call-analysis'
import { HttpError, type Env } from './http'

const NOW = new Date('2026-10-30T12:00:00.000Z')
const PERIOD = { periodStart: '2026-10-01T00:00:00.000Z', periodEnd: '2026-11-01T00:00:00.000Z' }
let pg: { db: PgliteDb; close: () => Promise<void> }
let spend: DrizzleAiSpendStore
let calls: CallAnalysisStore

/** A quota with a fixed limit that counts the credits taken, once per key, like the real meter. */
function meter(limit: number, used = 0) {
  const state = { used, keys: new Set<string>() }
  const usage = (): AiRequestUsage => aiRequestUsage({ limit, used: state.used, ...PERIOD })
  const quota: AiRequestMeter = {
    getUsage: async () => usage(),
    consume: async (_workspaceId, _at, options = {}) => {
      if (options.key && state.keys.has(options.key)) return { allowed: true, usage: usage() }
      const units = options.units ?? 1
      if (!options.force && state.used + units > limit) return { allowed: false, usage: usage() }
      state.used += units
      if (options.key) state.keys.add(options.key)
      return { allowed: true, usage: usage() }
    },
  }
  return { quota, state }
}

beforeAll(async () => {
  pg = await createPgliteDb()
  spend = new DrizzleAiSpendStore(pg.db)
  calls = new CallAnalysisStore(pg.db)
  await pg.db.execute(
    sql`insert into workspaces (id, name, base_currency, timezone, locale) values ('ws_ai', 'Ромашка', 'RUB', 'UTC', 'ru-RU')`,
  )
  await pg.db.execute(
    sql`insert into users (id, email, display_name, created_at) values ('user_ai', 'ai@aera.invalid', 'A', ${NOW.toISOString()})`,
  )
})
afterAll(async () => {
  await pg.close()
})
beforeEach(async () => {
  await pg.db.execute(sql`delete from ai_spend_events`)
  await pg.db.execute(sql`delete from call_analysis_jobs`)
})

describe('AI spend ledger', () => {
  it('records each event once and totals volumes by kind inside the window', async () => {
    const event = {
      id: 'ask:1',
      workspaceId: 'ws_ai',
      kind: 'ask' as const,
      subjectId: null,
      promptTokens: 1200,
      completionTokens: 300,
      audioMs: null,
      at: NOW.toISOString(),
    }
    await spend.record(event)
    await spend.record(event)
    await spend.record({ ...event, id: 'ask:2', promptTokens: null })
    await spend.record({ ...event, id: 'ask:old', at: '2026-01-01T00:00:00.000Z' })
    const totals = await spend.totals('ws_ai', new Date('2026-10-01'), new Date('2026-11-01'))
    expect(totals).toEqual([
      {
        kind: 'ask',
        count: 2,
        subjects: 0,
        // One answer without reported tokens: the sum is unknown, not a partial total.
        promptTokens: null,
        completionTokens: null,
        audioMs: 0,
        unmeasured: 1,
      },
    ])
  })

  it('reads operator prices from the environment and rejects malformed ones', () => {
    expect(aiUnitPricesFromEnv({})).toEqual({
      currency: 'RUB',
      llmInputPer1kTokensMinor: null,
      llmOutputPer1kTokensMinor: null,
      sttPerMinuteMinor: null,
    })
    expect(aiUnitPricesFromEnv({ AI_PRICE_STT_PER_MINUTE_KOPECKS: '120' }).sttPerMinuteMinor).toBe(
      120,
    )
    expect(() => aiUnitPricesFromEnv({ AI_PRICE_LLM_INPUT_PER_1K_TOKENS_KOPECKS: 'abc' })).toThrow(
      'AI_PRICE_LLM_INPUT_PER_1K_TOKENS_KOPECKS',
    )
  })
})

describe('operators', () => {
  it('reads operator user ids from the environment', () => {
    expect([...operatorUserIdsFromEnv({ AERA_OPERATOR_USER_IDS: ' u1, ,u2 ' })]).toEqual([
      'u1',
      'u2',
    ])
    expect(operatorUserIdsFromEnv({}).size).toBe(0)
  })
})

describe('call analysis inside the plan limit', () => {
  const audio: RecordingDownloader = async () => ({
    status: 200,
    contentType: 'audio/mpeg',
    bytes: new Uint8Array([1, 2, 3]),
  })
  let analyses = 0
  const ai = {
    transcribe: async (_r: unknown, onUsage?: (durationMs: number | null) => void) => {
      onUsage?.(95_000)
      return { text: 'Хотим купить', language: 'ru', segments: [], durationMs: 95_000 }
    },
    analyze: async (_t: string, _s: unknown, onUsage?: (u: unknown) => void) => {
      analyses += 1
      onUsage?.({ promptTokens: 800, completionTokens: 200 })
      if (analyses === 1) throw new Error('LLM_RETRYABLE')
      return {
        summary: 'Клиент готов купить',
        outcome: 'follow_up',
        leadClass: 'hot',
        objections: [],
        nextStep: null,
        risks: [],
      }
    },
  } as unknown as CloudRuCallAi

  async function run(quota: AiRequestMeter, times: number) {
    const worker = startCallAnalysisScheduler({
      store: calls,
      ai,
      download: audio,
      quota,
      spend,
      now: () => NOW,
      intervalMs: 1e9,
    })
    await worker.stop()
    for (let i = 0; i < times; i += 1) await worker.sweep()
  }
  const queue = () =>
    calls.insertPending({
      id: 'call_ai_1',
      workspaceId: 'ws_ai',
      ownerUserId: 'user_ai',
      externalCallId: 'pbx-ai-1',
      dealId: null,
      recordingUrl: 'https://pbx.example/rec/1.mp3',
      legalBasis: 'consent',
      noticeConfirmedAt: NOW.toISOString(),
      retentionDays: 30,
      now: NOW,
    })

  it('charges a call one credit per started minute and records every paid analysis attempt', async () => {
    analyses = 0
    const { quota, state } = meter(10)
    await queue()
    await run(quota, 4)
    // The failed analysis is retried later; push the clock past its backoff.
    await pg.db.execute(sql`update call_analysis_jobs set next_attempt_at = ${NOW.toISOString()}`)
    await run(quota, 1)
    const [job] = await calls.list('ws_ai')
    expect(job).toMatchObject({ state: 'succeeded' })
    // The mp3 length is unknown up front: 1 credit, then the 95 s the provider heard add 1 more.
    expect(state.used).toBe(2)
    const totals = await spend.totals('ws_ai', new Date('2026-10-01'), new Date('2026-11-01'))
    expect(totals.find((item) => item.kind === 'call_transcription')).toMatchObject({
      count: 1,
      audioMs: 95_000,
    })
    expect(totals.find((item) => item.kind === 'call_analysis')).toMatchObject({
      count: 2,
      promptTokens: 1600,
      completionTokens: 400,
    })
  })

  it('records every paid recognition attempt but counts the call once', async () => {
    let attempts = 0
    const flaky = {
      ...ai,
      transcribe: async (_r: unknown, onUsage?: (durationMs: number | null) => void) => {
        attempts += 1
        onUsage?.(attempts === 1 ? 60_000 : null)
        if (attempts === 1) throw new Error('STT_RETRYABLE')
        return { text: 'Хотим купить', language: 'ru', segments: [], durationMs: null }
      },
    } as unknown as CloudRuCallAi
    const { quota, state } = meter(10)
    await queue()
    const worker = startCallAnalysisScheduler({
      store: calls,
      ai: flaky,
      download: audio,
      quota,
      spend,
      now: () => NOW,
      intervalMs: 1e9,
    })
    await worker.stop()
    await worker.sweep()
    await worker.sweep()
    await pg.db.execute(sql`update call_analysis_jobs set next_attempt_at = ${NOW.toISOString()}`)
    await worker.sweep()
    expect(attempts).toBe(2)
    expect(state.used).toBe(1)
    const totals = await spend.totals('ws_ai', new Date('2026-10-01'), new Date('2026-11-01'))
    // Two paid attempts, one call; one attempt without a duration makes the audio unknown.
    expect(totals.find((item) => item.kind === 'call_transcription')).toMatchObject({
      count: 2,
      subjects: 1,
      audioMs: null,
      unmeasured: 1,
    })
  })

  it('charges a reported 30-minute call 30 credits before recognition, and refuses it when they do not fit', async () => {
    const long = () =>
      calls.insertPending({
        id: 'call_ai_long',
        workspaceId: 'ws_ai',
        ownerUserId: 'user_ai',
        externalCallId: 'pbx-ai-long',
        dealId: null,
        recordingUrl: 'https://pbx.example/rec/long.mp3',
        legalBasis: 'consent',
        noticeConfirmedAt: NOW.toISOString(),
        retentionDays: 30,
        durationMs: 30 * 60_000,
        now: NOW,
      })
    const tight = meter(29)
    await long()
    await run(tight.quota, 3)
    expect((await calls.list('ws_ai'))[0]).toMatchObject({
      state: 'failed',
      error_code: 'AI_REQUEST_LIMIT_REACHED',
    })
    expect(tight.state.used).toBe(0)
    await pg.db.execute(sql`delete from call_analysis_jobs`)
    const roomy = meter(100)
    await long()
    await run(roomy.quota, 2)
    // 30 credits up front; the provider heard 95 s, less than reported, so nothing is added.
    expect(roomy.state.used).toBe(30)
  })

  it('stops before recognition when the plan has no requests left', async () => {
    const { quota } = meter(5, 5)
    await queue()
    await run(quota, 3)
    const [job] = await calls.list('ws_ai')
    expect(job).toMatchObject({
      state: 'failed',
      error_code: 'AI_REQUEST_LIMIT_REACHED',
    })
    expect(await spend.totals('ws_ai', new Date('2026-10-01'), new Date('2026-11-01'))).toEqual([])
  })
})

describe('AI quota warning', () => {
  const workspace = { id: 'ws_ai', name: 'Ромашка <ООО>' } as Workspace

  it('signals plan managers once per level and period', async () => {
    expect(await aiQuotaSignals(meter(500, 100).quota)({ workspace, lang: 'ru', at: NOW })).toEqual(
      [],
    )
    const [near] = await aiQuotaSignals(meter(500, 410).quota)({ workspace, lang: 'ru', at: NOW })
    expect(near).toMatchObject({
      key: 'ai-quota:ws_ai:2026-10-01T00:00:00.000Z:near',
      title: 'ИИ-запросы почти закончились',
      link: '/account/billing',
      permission: 'billing.manage',
    })
    expect(near!.body).toContain('410 из 500, осталось 90')
    const [reached] = await aiQuotaSignals(meter(500, 500).quota)({
      workspace,
      lang: 'en',
      at: NOW,
    })
    expect(reached!.key).toBe('ai-quota:ws_ai:2026-10-01T00:00:00.000Z:reached')
    expect(reached!.body).toContain('call analysis are paused')
  })

  it('keeps warnings of different workspaces apart and never promises a free reset', async () => {
    const free = (used: number): AiRequestMeter => {
      const usage = aiRequestUsage({
        limit: 15,
        used,
        periodStart: FREE_AI_USAGE_PERIOD.start,
        periodEnd: FREE_AI_USAGE_PERIOD.end,
      })
      return { getUsage: async () => usage, consume: async () => ({ allowed: false, usage }) }
    }
    const other = { id: 'ws_other', name: 'Лютик' } as Workspace
    const [a] = await aiQuotaSignals(free(15))({ workspace, lang: 'ru', at: NOW })
    const [b] = await aiQuotaSignals(free(15))({ workspace: other, lang: 'ru', at: NOW })
    expect(a!.key).not.toBe(b!.key)
    expect(a!.body).toContain('не обновляются')
    expect(a!.body).not.toMatch(/декабр|до \d/)
    const [near] = await aiQuotaSignals(free(13))({ workspace, lang: 'en', at: NOW })
    expect(near!.body).toContain('do not renew')
    expect(near!.body).not.toContain('December')
  })

  it('sends the Telegram warning only to plan managers, with the name escaped', async () => {
    const alerts = aiQuotaTelegramAlerts(meter(500, 500).quota)
    expect(await alerts({ workspace, role: 'member', lang: 'ru', at: NOW })).toEqual([])
    const [alert] = await alerts({ workspace, role: 'owner', lang: 'ru', at: NOW })
    expect(alert!.keys).toEqual(['ai-quota:ws_ai:2026-10-01T00:00:00.000Z:reached'])
    expect(alert!.compose(new Set(alert!.keys))).toContain('Ромашка &lt;ООО&gt;')
  })
})

describe('GET /ai-usage', () => {
  const earlier = new Date(NOW.getTime() - 3_600_000).toISOString()
  function app(role: 'owner' | 'member', userId = 'user_ai') {
    const hono = new Hono<Env>()
    hono.onError((error, c) =>
      error instanceof HttpError
        ? c.json({ code: error.code, fields: error.fields ?? null }, error.status)
        : c.json({ code: 'INTERNAL' }, 500),
    )
    registerAiUsageRoutes(hono, {
      auth: { resolveAccess: async () => ({ userId }) } as never,
      store: {
        listMemberships: async () => [{ workspaceId: 'ws_ai', role, status: 'active' }],
        listWorkspaceIds: async () => ['ws_ai', 'ws_quiet'],
        forWorkspace: async () => ({
          getWorkspace: async () => ({ id: 'ws_ai', name: 'Ромашка', status: 'active' }),
        }),
      } as never,
      operators: new Set(['operator_1']),
      aiRequests: meter(500, 450).quota,
      spend,
      prices: aiUnitPricesFromEnv({
        AI_PRICE_LLM_INPUT_PER_1K_TOKENS_KOPECKS: '50',
        AI_PRICE_LLM_OUTPUT_PER_1K_TOKENS_KOPECKS: '150',
        AI_PRICE_STT_PER_MINUTE_KOPECKS: '120',
      }),
      now: () => NOW,
    })
    return hono
  }

  it('shows the plan manager requests, warning and volumes, and the operator what they cost', async () => {
    await spend.record({
      id: 'call_transcription:x',
      workspaceId: 'ws_ai',
      kind: 'call_transcription',
      subjectId: 'x',
      promptTokens: null,
      completionTokens: null,
      audioMs: 60_000,
      at: earlier,
    })
    await spend.record({
      id: 'call_analysis:x:1',
      workspaceId: 'ws_ai',
      kind: 'call_analysis',
      subjectId: 'x',
      promptTokens: 2000,
      completionTokens: 1000,
      audioMs: null,
      at: earlier,
    })
    const response = await app('owner').request('/workspaces/ws_ai/ai-usage?days=7')
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      requests: { used: 450, limit: 500, remaining: 50 },
      warning: 'near',
      spend: {
        totalCostMinor: 370,
        callAnalysis: { calls: 1, averageCostMinor: 370 },
      },
      cost: {
        currency: 'RUB',
        day: { totalCostMinor: 370, callAnalysis: { averageCostMinor: 370 } },
        month: { totalCostMinor: 370 },
      },
    })
    expect(JSON.stringify(body)).not.toMatch(/gigachat|whisper|cloud\.ru/i)

    expect((await app('owner').request('/operator/ai-spend')).status).toBe(404)
    const operator = await app('member', 'operator_1').request('/operator/ai-spend?days=7')
    expect(operator.status).toBe(200)
    expect(await operator.json()).toMatchObject({
      pricesConfigured: true,
      workspaces: [
        {
          workspaceId: 'ws_ai',
          name: 'Ромашка',
          spend: { totalCostMinor: 370, callAnalysis: { calls: 1, averageCostMinor: 370 } },
        },
      ],
    })
  })

  it('averages a call over the calls first recognised in the window, with all their stages', async () => {
    const event = (id: string, subjectId: string, stage: 'stt' | 'llm', at: string) =>
      spend.record({
        id,
        workspaceId: 'ws_ai',
        kind: stage === 'stt' ? 'call_transcription' : 'call_analysis',
        subjectId,
        promptTokens: stage === 'llm' ? 2000 : null,
        completionTokens: stage === 'llm' ? 1000 : null,
        audioMs: stage === 'stt' ? 60_000 : null,
        at,
      })
    const before = new Date(NOW.getTime() - 10 * 86_400_000).toISOString()
    // Call A was recognised before the window and analysed in it; call B is wholly in it.
    await event('stt:a', 'a', 'stt', before)
    await event('llm:a', 'a', 'llm', earlier)
    await event('stt:b', 'b', 'stt', earlier)
    await event('llm:b', 'b', 'llm', earlier)
    const operator = await app('member', 'operator_1').request('/operator/ai-spend?days=7')
    const [row] = ((await operator.json()) as { workspaces: Array<{ spend: unknown }> }).workspaces
    // Each call costs 120 + 250 = 370; the window holds one recognised call, B.
    expect(row!.spend).toMatchObject({ callAnalysis: { calls: 1, averageCostMinor: 370 } })
  })

  it('shows a missing price as unknown, not zero, on the customer route', async () => {
    const hono = new Hono<Env>()
    hono.onError((error, c) =>
      error instanceof HttpError
        ? c.json({ code: error.code, fields: error.fields ?? null }, error.status)
        : c.json({ code: 'INTERNAL' }, 500),
    )
    registerAiUsageRoutes(hono, {
      auth: { resolveAccess: async () => ({ userId: 'user_ai' }) } as never,
      store: {
        listMemberships: async () => [{ workspaceId: 'ws_ai', role: 'owner', status: 'active' }],
        listWorkspaceIds: async () => ['ws_ai'],
        forWorkspace: async () => ({
          getWorkspace: async () => ({ id: 'ws_ai', name: 'Ромашка', status: 'active' }),
        }),
      } as never,
      spend,
      prices: aiUnitPricesFromEnv({}),
      now: () => NOW,
    })
    await spend.record({
      id: 'ask:unknown-price',
      workspaceId: 'ws_ai',
      kind: 'ask',
      subjectId: null,
      promptTokens: 1000,
      completionTokens: 100,
      audioMs: null,
      at: earlier,
    })
    const body = (await (await hono.request('/workspaces/ws_ai/ai-usage?days=7')).json()) as {
      spend: { totalCostMinor: number | null; pricesConfigured: boolean }
    }
    expect(body.spend.pricesConfigured).toBe(false)
    expect(body.spend.totalCostMinor).toBeNull()
  })

  it('is closed to members without the plan permission and checks the window', async () => {
    expect((await app('member').request('/workspaces/ws_ai/ai-usage')).status).toBe(403)
    expect((await app('owner').request('/workspaces/ws_ai/ai-usage?days=0')).status).toBe(400)
  })
})
