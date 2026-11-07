import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import { workspaceRoleHasPermission } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'
import { RateLimiter } from './rate-limit'

/**
 * ASK voice has an independent opt-in. A source/archive grant, microphone permission, or
 * an existing Ask message is never consent to disclose an audio recording to STT.
 * Audio stays in request memory and is never persisted, forwarded to chat, or logged.
 */
export const ASK_VOICE_MAX_BYTES = 1_500_000
export const ASK_VOICE_MAX_SECONDS = 30
const BASE = 'https://foundation-models.api.cloud.ru/v1/audio/transcriptions'
const MODEL = 'openai/whisper-large-v3'
const ALLOWED = new Set(['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/x-wav', 'audio/mpeg'])

type VoiceMime = 'audio/webm' | 'audio/mp4' | 'audio/ogg' | 'audio/wav' | 'audio/x-wav' | 'audio/mpeg'

function knownSignature(bytes: Uint8Array, mime: VoiceMime): boolean {
  if (bytes.length < 12) return false
  const first = String.fromCharCode(...bytes.slice(0, 4))
  if (mime === 'audio/webm') return bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3
  if (mime === 'audio/mp4') return String.fromCharCode(...bytes.slice(4, 8)) === 'ftyp'
  if (mime === 'audio/ogg') return first === 'OggS'
  if (mime === 'audio/wav' || mime === 'audio/x-wav')
    return first === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WAVE'
  return first.startsWith('ID3') || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
}

export function checkedVoiceAudio(raw: Uint8Array, contentType: string | undefined): { bytes: Uint8Array; mime: VoiceMime } {
  const mime = contentType?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (!ALLOWED.has(mime)) throw new HttpError(400, 'VOICE_MIME_UNSUPPORTED', 'errors.validation')
  if (raw.byteLength < 12 || raw.byteLength > ASK_VOICE_MAX_BYTES)
    throw new HttpError(413, 'VOICE_SIZE_INVALID', 'errors.payloadTooLarge')
  if (!knownSignature(raw, mime as VoiceMime))
    throw new HttpError(400, 'VOICE_AUDIO_INVALID', 'errors.validation')
  return { bytes: raw, mime: mime as VoiceMime }
}

/** A single bounded STT call; failures never include provider response bodies, audio, or transcript. */
export async function transcribeAskVoice(
  audio: { bytes: Uint8Array; mime: VoiceMime },
  options: { apiKey: string; fetcher?: typeof fetch; maxSeconds?: number },
): Promise<{ text: string; language: string | null }> {
  const form = new FormData()
  form.set('model', MODEL)
  form.set('response_format', 'verbose_json')
  const binary = new Uint8Array(audio.bytes.byteLength)
  binary.set(audio.bytes)
  const extension = audio.mime === 'audio/webm' ? 'webm' : audio.mime === 'audio/ogg' ? 'ogg'
    : audio.mime === 'audio/mp4' ? 'm4a' : audio.mime === 'audio/mpeg' ? 'mp3' : 'wav'
  form.set('file', new Blob([binary.buffer], { type: audio.mime }), 'ask-recording.' + extension)
  let response: Response
  try {
    response = await (options.fetcher ?? fetch)(BASE, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + options.apiKey },
      body: form,
      signal: AbortSignal.timeout(35_000),
    })
  } catch {
    throw new HttpError(503, 'VOICE_STT_UNAVAILABLE', 'errors.internal')
  }
  if (!response.ok) throw new HttpError(503, 'VOICE_STT_UNAVAILABLE', 'errors.internal')
  const data: unknown = await response.json().catch(() => null)
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new HttpError(502, 'VOICE_STT_INVALID', 'errors.internal')
  const result = data as Record<string, unknown>
  if (
    typeof result.duration !== 'number' ||
    !Number.isFinite(result.duration) || result.duration < 0 ||
    result.duration > (options.maxSeconds ?? ASK_VOICE_MAX_SECONDS)
  ) throw new HttpError(422, 'VOICE_TOO_LONG', 'errors.validation')
  if (typeof result.text !== 'string')
    throw new HttpError(422, 'VOICE_STT_EMPTY', 'errors.validation')
  const text = result.text.normalize('NFC').replace(/[\p{Cc}]/gu, ' ').trim()
  if (!text) throw new HttpError(422, 'VOICE_STT_EMPTY', 'errors.validation')
  if ([...text].length > 500) throw new HttpError(422, 'VOICE_TRANSCRIPT_TOO_LONG', 'errors.validation')
  return { text, language: typeof result.language === 'string' ? result.language.slice(0, 16) : null }
}

export function registerAskAeraVoiceRoutes(
  app: Hono<Env>,
  deps: {
    auth: AuthService
    tenants: TenantStore
    enabled: boolean
    allowedWorkspaceIds?: ReadonlySet<string>
    apiKey?: string
    fetcher?: typeof fetch
    now?: () => Date
  },
) {
  const now = deps.now ?? (() => new Date())
  const shortLimit = new RateLimiter(now, 5, 10 * 60_000)
  const dailyLimit = new RateLimiter(now, 40, 24 * 60 * 60_000)
  // Global flag is never sufficient: allow only explicitly opted-in workspaces.
  const voiceEnabledFor = (workspaceId: string) =>
    deps.enabled && Boolean(deps.apiKey) && deps.allowedWorkspaceIds?.has(workspaceId) === true

  const access = async (c: Context<Env>) => {
    const token = bearer(c.req.header('authorization'))
    const { userId } = await deps.auth.resolveAccess(token)
    const workspaceId = c.req.param('workspaceId')
    if (!workspaceId) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    const membership = (await deps.tenants.listMemberships(userId)).find(
      (m) => m.workspaceId === workspaceId && m.status === 'active',
    )
    if (!membership) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, 'analytics.read'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const repo = await deps.tenants.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { userId, workspaceId, repo }
  }

  app.get('/workspaces/:workspaceId/ask-aera/voice/capabilities', async (c) => {
    const actor = await access(c)
    return c.json({
      enabled: voiceEnabledFor(actor.workspaceId),
      maxBytes: ASK_VOICE_MAX_BYTES,
      maxDurationSeconds: ASK_VOICE_MAX_SECONDS,
      transcriptRequiresReview: true,
      audioRetention: 'not_stored_by_aera',
    })
  })

  app.post('/workspaces/:workspaceId/ask-aera/voice/transcribe', async (c) => {
    const actor = await access(c)
    if (!voiceEnabledFor(actor.workspaceId) || !deps.apiKey)
      throw new HttpError(503, 'VOICE_STT_DISABLED', 'errors.internal')
    if (c.req.header('x-aera-voice-consent') !== 'true')
      throw new HttpError(403, 'VOICE_CONSENT_REQUIRED', 'errors.forbidden')
    const declared = Number(c.req.header('content-length') ?? '0')
    if (!Number.isFinite(declared) || declared > ASK_VOICE_MAX_BYTES)
      throw new HttpError(413, 'VOICE_SIZE_INVALID', 'errors.payloadTooLarge')
    // The app's route-specific bodyLimit must run before this allocation.
    const audio = checkedVoiceAudio(new Uint8Array(await c.req.arrayBuffer()), c.req.header('content-type'))
    const key = actor.workspaceId + ':' + actor.userId
    if (!shortLimit.allow(key) || !dailyLimit.allow(key))
      throw new HttpError(429, 'VOICE_RATE_LIMITED', 'errors.rateLimited')
    await actor.repo.appendAudit({
      id: randomUUID(),
      actorId: actor.userId,
      action: 'ask_aera_voice_stt_requested',
      targetType: 'workspace',
      targetId: actor.workspaceId,
      at: now().toISOString(),
      details: { mime: audio.mime, sizeBytes: audio.bytes.byteLength, consent: 'explicit_one_request' },
    })
    const transcript = await transcribeAskVoice(audio, {
      apiKey: deps.apiKey,
      ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
    })
    // Recheck the same authenticated actor and active membership after network IO, before disclosure.
    const after = await access(c)
    if (after.userId !== actor.userId || after.workspaceId !== actor.workspaceId)
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    await actor.repo.appendAudit({
      id: randomUUID(),
      actorId: actor.userId,
      action: 'ask_aera_voice_stt_completed',
      targetType: 'workspace',
      targetId: actor.workspaceId,
      at: now().toISOString(),
      details: { textLength: [...transcript.text].length, noAudioRetention: true },
    })
    c.header('cache-control', 'no-store')
    return c.json({
      workspaceId: actor.workspaceId,
      transcript: transcript.text,
      language: transcript.language,
      reviewed: false,
      sentToAsk: false,
    })
  })
}
