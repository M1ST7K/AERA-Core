import { describe, expect, it } from 'vitest'
import { CloudRuCallAi, recordingType } from './call-analysis'

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}
const row = {
  recording_bytes: new Uint8Array([1, 2, 3]),
  mime_type: 'audio/mpeg',
  file_name: 'call.mp3',
}

describe('CloudRuCallAi', () => {
  it('uses internal Whisper and keeps timestamped evidence source', async () => {
    let url = ''
    let auth = ''
    const ai = new CloudRuCallAi('secret', undefined, async (input, init) => {
      url = String(input)
      auth = new Headers(init?.headers).get('authorization') ?? ''
      return json(200, {
        text: 'Hello',
        language: 'en',
        segments: [{ start: 1.2, end: 2.4, text: 'Hello' }],
      })
    })
    await expect(ai.transcribe(row as never)).resolves.toEqual({
      text: 'Hello',
      language: 'en',
      segments: [{ start: 1.2, end: 2.4, text: 'Hello' }],
      // Without a reported duration the billed length is unknown: speech can end before the file.
      durationMs: null,
    })
    expect(url).toBe('https://foundation-models.api.cloud.ru/v1/audio/transcriptions')
    expect(auth).toBe('Bearer secret')
  })

  it('rejects empty transcription instead of inventing text', async () => {
    const ai = new CloudRuCallAi('secret', undefined, async () =>
      json(200, { text: '', duration: 7.5 }),
    )
    const billed: Array<number | null> = []
    await expect(ai.transcribe(row as never, (ms) => billed.push(ms))).rejects.toThrow('STT_EMPTY')
    // A silent recording is still paid recognition.
    expect(billed).toEqual([7500])
  })

  it('requests structured GigaChat analysis and accepts only valid shape', async () => {
    let body: Record<string, unknown> = {}
    const ai = new CloudRuCallAi('secret', undefined, async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>
      return json(200, {
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: 'Customer needs follow-up.',
                outcome: 'follow_up',
                objections: [
                  { text: 'Price', evidence: { start: 10, end: 12, quote: 'too expensive' } },
                ],
                nextStep: { text: 'Send proposal', evidence: null },
                risks: [],
              }),
            },
          },
        ],
      })
    })
    const result = await ai.analyze('too expensive', [
      { start: 10, end: 12, text: 'too expensive' },
    ])
    expect(result.outcome).toBe('follow_up')
    expect(body.model).toBe('GigaChat/GigaChat-3-Pro')
    expect(body.response_format).toEqual({ type: 'json_object' })
  })

  it('fails closed on malformed model output', async () => {
    const ai = new CloudRuCallAi('secret', undefined, async () =>
      json(200, { choices: [{ message: { content: '{"summary":"x"}' } }] }),
    )
    await expect(ai.analyze('x', [])).rejects.toThrow('LLM_INVALID')
  })
})

describe('lead class', () => {
  const reply = (content: unknown) =>
    new CloudRuCallAi('secret', undefined, async () =>
      json(200, { choices: [{ message: { content: JSON.stringify(content) } }] }),
    )
  const base = { summary: 'x', outcome: 'follow_up', objections: [], nextStep: null, risks: [] }

  it('keeps a valid class, defaults a missing one to unknown and rejects others', async () => {
    await expect(reply({ ...base, leadClass: 'hot' }).analyze('x', [])).resolves.toMatchObject({
      leadClass: 'hot',
    })
    await expect(reply(base).analyze('x', [])).resolves.toMatchObject({ leadClass: 'unknown' })
    await expect(reply({ ...base, leadClass: 'lukewarm' }).analyze('x', [])).rejects.toThrow(
      'LLM_INVALID',
    )
  })
})

describe('spend volume', () => {
  it('takes the reported audio duration, else unknown', async () => {
    const stt = (body: unknown) =>
      new CloudRuCallAi('secret', undefined, async () => json(200, body)).transcribe(row as never)
    await expect(stt({ text: 'x', duration: 61.5 })).resolves.toMatchObject({ durationMs: 61_500 })
    await expect(stt({ text: 'x' })).resolves.toMatchObject({ durationMs: null })
  })

  it('reports tokens even when the analysis is then rejected', async () => {
    const seen: unknown[] = []
    const ai = new CloudRuCallAi('secret', undefined, async () =>
      json(200, {
        choices: [{ message: { content: '{"summary":"x"}' } }],
        usage: { prompt_tokens: 900, completion_tokens: 40 },
      }),
    )
    await expect(ai.analyze('x', [], (usage) => seen.push(usage))).rejects.toThrow('LLM_INVALID')
    expect(seen).toEqual([{ promptTokens: 900, completionTokens: 40 }])
  })
})

describe('recordingType', () => {
  it('trusts audio headers and falls back to the file name only for generic binaries', () => {
    const url = (path: string) => new URL(`https://pbx.example${path}`)
    expect(recordingType(url('/a'), 'audio/mpeg')).toBe('audio/mpeg')
    expect(recordingType(url('/rec.mp3'), 'application/octet-stream')).toBe('audio/mpeg')
    expect(recordingType(url('/rec.wav'), null)).toBe('audio/wav')
    expect(recordingType(url('/rec.mp3'), 'text/html')).toBeNull()
    expect(recordingType(url('/rec.exe'), null)).toBeNull()
  })
})
