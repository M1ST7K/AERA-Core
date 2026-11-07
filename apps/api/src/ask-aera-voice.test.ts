import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { checkedVoiceAudio, registerAskAeraVoiceRoutes, transcribeAskVoice, ASK_VOICE_MAX_BYTES } from './ask-aera-voice'
import { HttpError, type Env } from './http'
import type { AuthService } from '@aera/auth'
import type { TenantStore } from '@aera/ingestion'

const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d, 0x80])

function mock(enabled = true, allowedWorkspaceIds: ReadonlySet<string> = new Set(['ws_a'])) {
  const auth = { resolveAccess: vi.fn(async () => ({ userId: 'user_a' })) }
  const repo = {
    getWorkspace: vi.fn(async () => ({ status: 'active' })),
    appendAudit: vi.fn(async (_audit: unknown) => {}),
  }
  const tenants = {
    listMemberships: vi.fn(async () => [{ workspaceId: 'ws_a', status: 'active', role: 'owner' }]),
    forWorkspace: vi.fn(async () => repo),
  }
  const fetcher = vi.fn(async () => new Response(
    JSON.stringify({ text: 'Какая выручка?', language: 'ru', duration: 1.2 }),
    { status: 200 },
  ))
  const app = new Hono<Env>().basePath('/v1')
  app.onError((error, c) => error instanceof HttpError
    ? c.json({ error: { code: error.code } }, error.status)
    : c.json({ error: { code: 'INTERNAL' } }, 500))
  registerAskAeraVoiceRoutes(app, {
    auth: auth as unknown as AuthService,
    tenants: tenants as unknown as TenantStore,
    enabled,
    allowedWorkspaceIds,
    apiKey: 'private-in-test',
    fetcher: fetcher as typeof fetch,
  })
  const url = 'http://localhost/v1/workspaces/ws_a/ask-aera/voice/transcribe'
  const post = (headers: Record<string, string> = {}, bytes: Uint8Array = webm) =>
    app.request(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer valid',
        'content-type': 'audio/webm',
        'x-aera-voice-consent': 'true',
        ...headers,
      },
      body: Uint8Array.from(bytes),
    })
  return { auth, repo, tenants, fetcher, app, post, url }
}

describe('ASK voice audio guard', () => {
  it('accepts valid small browser WebM only with a matching media signature', () => {
    expect(checkedVoiceAudio(webm, 'audio/webm;codecs=opus').mime).toBe('audio/webm')
    expect(() => checkedVoiceAudio(webm, 'audio/mp4')).toThrow('VOICE_AUDIO_INVALID')
    expect(() => checkedVoiceAudio(webm, 'text/plain')).toThrow('VOICE_MIME_UNSUPPORTED')
    expect(() => checkedVoiceAudio(new Uint8Array(ASK_VOICE_MAX_BYTES + 1), 'audio/webm'))
      .toThrow('VOICE_SIZE_INVALID')
  })

  it('passes a named audio file to Cloud.ru without persisting it', async () => {
    const audio = checkedVoiceAudio(webm, 'audio/webm')
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const file = (init?.body as FormData).get('file')
      expect(file).toBeInstanceOf(File)
      expect((file as File).name).toBe('ask-recording.webm')
      expect((file as File).size).toBe(webm.length)
      return new Response(JSON.stringify({ text: 'hello', language: 'en', duration: 0.5 }), { status: 200 })
    })
    expect((await transcribeAskVoice(audio, { apiKey: 'test', fetcher: fetcher as typeof fetch })).text)
      .toBe('hello')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('never trusts empty, overlength, or malformed STT as a transcript', async () => {
    const audio = checkedVoiceAudio(webm, 'audio/webm')
    for (const result of [
      { text: '   ', duration: 1 },
      { text: 'test', duration: 35 },
      { text: 'x'.repeat(501), duration: 1 },
      { text: 'duration missing' },
      { text: 'negative duration', duration: -1 },
    ]) {
      await expect(transcribeAskVoice(audio, {
        apiKey: 'test',
        fetcher: vi.fn(async () => new Response(JSON.stringify(result), { status: 200 })) as typeof fetch,
      })).rejects.toBeInstanceOf(HttpError)
    }
    await expect(transcribeAskVoice(audio, {
      apiKey: 'test',
      fetcher: vi.fn(async () => new Response('not available', { status: 502 })) as typeof fetch,
    })).rejects.toThrow('VOICE_STT_UNAVAILABLE')
  })

  it('advertises feature capability for an authenticated workspace member', async () => {
    const { app } = mock()
    const response = await app.request('http://localhost/v1/workspaces/ws_a/ask-aera/voice/capabilities', {
      headers: { authorization: 'Bearer valid' },
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      enabled: true, audioRetention: 'not_stored_by_aera', transcriptRequiresReview: true,
    })
  })

  it('requires explicit per-request audio consent before provider disclosure', async () => {
    const t = mock()
    const response = await t.post({ 'x-aera-voice-consent': 'false' })
    expect(response.status).toBe(403)
    expect(t.fetcher).not.toHaveBeenCalled()
    expect(t.repo.appendAudit).not.toHaveBeenCalled()
  })

  it('transcribes once, audits only metadata, and never auto-sends to Ask', async () => {
    const t = mock()
    const response = await t.post()
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      workspaceId: 'ws_a', transcript: 'Какая выручка?', reviewed: false, sentToAsk: false,
    })
    expect(t.fetcher).toHaveBeenCalledTimes(1)
    expect(t.repo.appendAudit).toHaveBeenCalledTimes(2)
    const audits = t.repo.appendAudit.mock.calls.map((call) => call[0])
    expect(JSON.stringify(audits)).not.toContain('Какая выручка')
    expect(JSON.stringify(audits)).not.toContain('private-in-test')
  })

  it('discards transcript if actor loses permission while STT is running', async () => {
    const t = mock()
    t.tenants.listMemberships
      .mockResolvedValueOnce([{ workspaceId: 'ws_a', status: 'active', role: 'owner' }])
      .mockResolvedValueOnce([])
    const response = await t.post()
    expect(response.status).toBe(404)
    expect(t.repo.appendAudit).toHaveBeenCalledTimes(1)
  })

  it('rejects cross-workspace callers and does not reach STT', async () => {
    const t = mock()
    const response = await t.app.request(t.url.replace('ws_a', 'ws_other'), {
      method: 'POST',
      headers: { authorization: 'Bearer valid', 'content-type': 'audio/webm', 'x-aera-voice-consent': 'true' },
      body: webm,
    })
    expect(response.status).toBe(404)
    expect(t.fetcher).not.toHaveBeenCalled()
  })


  it('rejects an expired or revoked session before audio is forwarded', async () => {
    const t = mock()
    t.auth.resolveAccess.mockRejectedValueOnce(new HttpError(401, 'SESSION_REVOKED', 'errors.auth.SESSION_REVOKED'))
    const response = await t.post()
    expect(response.status).toBe(401)
    expect(t.fetcher).not.toHaveBeenCalled()
    expect(t.repo.appendAudit).not.toHaveBeenCalled()
  })

  it('rejects a frozen or inactive workspace before provider disclosure', async () => {
    const t = mock()
    t.repo.getWorkspace.mockResolvedValueOnce({ status: 'frozen' })
    const response = await t.post()
    expect(response.status).toBe(404)
    expect(t.fetcher).not.toHaveBeenCalled()
  })

  it('rejects mismatched MIME and does not send an invalid recording to STT', async () => {
    const t = mock()
    const response = await t.post({ 'content-type': 'audio/mp4' })
    expect(response.status).toBe(400)
    expect(t.fetcher).not.toHaveBeenCalled()
    expect(t.repo.appendAudit).not.toHaveBeenCalled()
  })

  it('keeps STT closed without explicit workspace allowlist despite global flag', async () => {
    const t = mock(true, new Set())
    const capability = await t.app.request(
      'http://localhost/v1/workspaces/ws_a/ask-aera/voice/capabilities',
      { headers: { authorization: 'Bearer valid' } },
    )
    expect(capability.status).toBe(200)
    expect(await capability.json()).toMatchObject({ enabled: false })
    const response = await t.post()
    expect(response.status).toBe(503)
    expect(t.fetcher).not.toHaveBeenCalled()
    expect(t.repo.appendAudit).not.toHaveBeenCalled()
  })

  it('does not reach STT in an unlisted workspace', async () => {
    const t = mock(true, new Set(['ws_other']))
    const response = await t.post()
    expect(response.status).toBe(503)
    expect(t.fetcher).not.toHaveBeenCalled()
  })

  it('returns a disabled capability without ever allowing upload when feature is off', async () => {
    const t = mock(false)
    const response = await t.app.request(
      'http://localhost/v1/workspaces/ws_a/ask-aera/voice/capabilities',
      { headers: { authorization: 'Bearer valid' } },
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ enabled: false })
    const uploaded = await t.post()
    expect(uploaded.status).toBe(503)
    expect(t.fetcher).not.toHaveBeenCalled()
  })

  it('does not leak provider errors or return a transcript on upstream failure', async () => {
    const t = mock()
    t.fetcher.mockResolvedValueOnce(new Response('private provider details', { status: 503 }))
    const response = await t.post()
    expect(response.status).toBe(503)
    const payload = await response.text()
    expect(payload).not.toContain('private provider details')
    expect(payload).not.toContain('Какая выручка')
    expect(t.repo.appendAudit).toHaveBeenCalledTimes(1)
  })

  it('rejects transcription if the authenticated user changes during provider processing', async () => {
    const t = mock()
    t.auth.resolveAccess
      .mockResolvedValueOnce({ userId: 'user_a' })
      .mockResolvedValueOnce({ userId: 'user_b' })
    const response = await t.post()
    expect(response.status).toBe(403)
    expect(t.fetcher).toHaveBeenCalledTimes(1)
    expect(t.repo.appendAudit).toHaveBeenCalledTimes(1)
  })

  it('rate-limits repeated recordings per member independently of chat usage', async () => {
    const t = mock()
    const responses = await Promise.all(Array.from({ length: 6 }, () => t.post()))
    expect(responses.filter((r) => r.status === 200)).toHaveLength(5)
    expect(responses.filter((r) => r.status === 429)).toHaveLength(1)
  })
})
