import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cloudRuFoundationModelsConfigFromEnv,
  improveWithCloudRu,
  listCloudRuModels,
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
      fastModel: 'ai-sage/GigaChat3-10B-A1.8B',
      qualityModel: 'ai-sage/GigaChat3.5-432B-A28B',
    })
  })

  it('lists models with Bearer authentication', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'fast-model' }, { id: 'quality-model' }] }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await expect(listCloudRuModels(config)).resolves.toEqual(['fast-model', 'quality-model'])
    expect(fetchMock).toHaveBeenCalledWith(
      'https://foundation-models.api.cloud.ru/v1/models',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-key' }) }),
    )
  })

  it('uses the requested tier and never sends an OAuth request', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'Полезный ответ' } }] }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      improveWithCloudRu({ question: 'Почему?', factualAnswer: 'Выручка 10 ₽.', locale: 'ru', tier: 'quality', config }),
    ).resolves.toBe('Полезный ответ')
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://foundation-models.api.cloud.ru/v1/chat/completions')
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'quality-model', temperature: 0.2 })
  })
})
