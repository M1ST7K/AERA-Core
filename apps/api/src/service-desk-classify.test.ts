import { DEFAULT_SERVICE_TOPICS } from '@aera/domain'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { classifyServiceTicketTopic } from './service-desk-classify'
import { completeJsonWithCloudRu } from './gigachat'

const config = {
  apiKey: 'test-key',
  fastModel: 'GigaChat/GigaChat-3-Pro',
  qualityModel: 'GigaChat/GigaChat-3-Pro',
}

afterEach(() => vi.unstubAllGlobals())

describe('classifyServiceTicketTopic', () => {
  it('masks phones and emails before Cloud.ru and accepts only a catalog id', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ choices: [{ message: { content: '{"topicId":"billing"}' } }] }),
        {
          status: 200,
        },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      classifyServiceTicketTopic({
        subject: 'Счёт ivan@firma.ru',
        description: 'Звоните +7 (916) 123-45-67',
        catalog: DEFAULT_SERVICE_TOPICS,
        config,
      }),
    ).resolves.toEqual({ id: 'billing', label: 'Оплата' })
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as {
      model: string
      messages: Array<{ content: string }>
    }
    expect(body.model).toBe('GigaChat/GigaChat-3-Pro')
    expect(body.messages[1]?.content).toContain('[email]')
    expect(body.messages[1]?.content).toContain('[phone]')
    expect(body.messages[1]?.content).not.toContain('ivan@firma.ru')
    expect(body.messages[1]?.content).not.toContain('916')
  })

  it('leaves the ticket untagged when the model names a topic that is not in the catalog', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ choices: [{ message: { content: '{"topicId":"скидка"}' } }] }),
            { status: 200 },
          ),
        ),
    )
    await expect(
      classifyServiceTicketTopic({
        subject: 'Скидка',
        description: '',
        catalog: DEFAULT_SERVICE_TOPICS,
        config,
      }),
    ).resolves.toBeNull()
  })
})

describe('completeJsonWithCloudRu', () => {
  it('requests JSON from GigaChat-3-Pro and reports usage even for empty content', async () => {
    const usage: unknown[] = []
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({
              choices: [{ message: { content: '' } }],
              usage: { prompt_tokens: 9 },
            }),
            { status: 200 },
          ),
        ),
    )
    await expect(
      completeJsonWithCloudRu({
        system: 'x',
        user: 'y',
        config,
        onUsage: (reported) => usage.push(reported),
      }),
    ).rejects.toThrow(/empty/)
    expect(usage).toEqual([{ promptTokens: 9, completionTokens: null }])
  })
})
