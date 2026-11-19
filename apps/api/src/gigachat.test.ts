import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  answerOpenWithCloudRu,
  cloudRuFoundationModelsConfigFromEnv,
  improveWithCloudRu,
  listCloudRuModels,
  llmUsageOf,
} from './gigachat'

const config = {
  apiKey: 'test-key',
  fastModel: 'fast-model',
  qualityModel: 'quality-model',
}

afterEach(() => vi.unstubAllGlobals())

describe('Cloud.ru Foundation Models', () => {
  it('loads the secret and model routing from env', () => {
    expect(cloudRuFoundationModelsConfigFromEnv({ CLOUDRU_API_KEY: ' secret ' })).toMatchObject({
      apiKey: 'secret',
      fastModel: 'GigaChat/GigaChat-3-Pro',
      qualityModel: 'GigaChat/GigaChat-3-Pro',
    })
  })

  it('lists models with Bearer authentication', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'fast-model' }, { id: 'quality-model' }] }), {
        status: 200,
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await expect(listCloudRuModels(config)).resolves.toEqual(['fast-model', 'quality-model'])
    expect(fetchMock).toHaveBeenCalledWith(
      'https://foundation-models.api.cloud.ru/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-key' }),
      }),
    )
  })

  it('uses the requested tier and never sends an OAuth request', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'Полезный ответ' } }] }), {
        status: 200,
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      improveWithCloudRu({
        question: 'Почему?',
        factualAnswer: 'Выручка 10 ₽.',
        locale: 'ru',
        tier: 'quality',
        config,
      }),
    ).resolves.toBe('Полезный ответ')
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://foundation-models.api.cloud.ru/v1/chat/completions')
    const body = JSON.parse(String(init.body)) as {
      model: string
      temperature: number
      messages: Array<{ role: string; content: string }>
    }
    expect(body).toMatchObject({ model: 'quality-model', temperature: 0.2 })
    expect(body.messages[0]?.content).toMatch(/Never recompute/)
    expect(body.messages[0]?.content).toMatch(/money/)
  })

  it('passes Core metric facts and never asks the model to invent money', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'Ответ' } }] }), {
        status: 200,
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await improveWithCloudRu({
      question: 'Сколько выручки?',
      factualAnswer: 'Оплаченная выручка 10 ₽.',
      boundFacts: 'verified_paid_revenue: current=1000 comparison=900 unit=money',
      locale: 'ru',
      tier: 'fast',
      config,
    })
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as {
      messages: Array<{ content: string }>
    }
    expect(body.messages[1]?.content).toContain('current=1000')
    expect(body.messages[0]?.content).toMatch(/do not estimate/i)
  })
})

describe('paid but empty answers', () => {
  it('records token usage before rejecting an empty completion on both Ask paths', async () => {
    const empty = () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '  ' } }],
          usage: { prompt_tokens: 50, completion_tokens: 2 },
        }),
        { status: 200 },
      )
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => empty()),
    )
    const seen: unknown[] = []
    await expect(
      improveWithCloudRu({
        question: 'Почему?',
        factualAnswer: 'Выручка 10 ₽.',
        locale: 'ru',
        tier: 'fast',
        config,
        onUsage: (usage) => seen.push(usage),
      }),
    ).rejects.toThrow('empty')
    await expect(
      answerOpenWithCloudRu({
        question: 'Что с продажами?',
        facts: '',
        history: [],
        locale: 'ru',
        config,
        onUsage: (usage) => seen.push(usage),
      }),
    ).rejects.toThrow('empty')
    expect(seen).toEqual([
      { promptTokens: 50, completionTokens: 2 },
      { promptTokens: 50, completionTokens: 2 },
    ])
  })
})

describe('llmUsageOf', () => {
  it('keeps reported token counts and leaves missing or malformed ones unknown', () => {
    expect(llmUsageOf({ usage: { prompt_tokens: 120, completion_tokens: 30 } })).toEqual({
      promptTokens: 120,
      completionTokens: 30,
    })
    expect(llmUsageOf({})).toEqual({ promptTokens: null, completionTokens: null })
    expect(llmUsageOf({ usage: { prompt_tokens: -1, completion_tokens: '3' } })).toEqual({
      promptTokens: null,
      completionTokens: null,
    })
  })
})

describe('model prompt PII choke point', () => {
  it('masks any email left in the facts but keeps amounts, dates and layout', async () => {
    const bodies: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(String(init.body))
        return Response.json({ choices: [{ message: { content: 'Ок.' } }] })
      }),
    )
    await answerOpenWithCloudRu({
      question: 'Кто клиент?',
      facts:
        'Open deals: 2, known amount 12 500 000 ₽\n\n- client Иван, ivan.petrov@corp.ru, updated 2026-11-19',
      history: [],
      locale: 'ru',
      config,
    })
    const system = (JSON.parse(bodies[0]!) as { messages: Array<{ content: string }> }).messages[0]!
      .content
    expect(system).not.toContain('ivan.petrov@corp.ru')
    expect(system).toContain(
      'Open deals: 2, known amount 12 500 000 ₽\n\n- client Иван, [email], updated 2026-11-19',
    )
  })
})
