import { createHash, randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { AeraDatabase } from '@aera/db'
import { workspaceRoleHasPermission } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { sql } from 'drizzle-orm'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'

const MAX_RECORDING_BYTES = 25 * 1024 * 1024
const MAX_ATTEMPTS = 5
const CLOUDRU_BASE = 'https://foundation-models.api.cloud.ru/v1'
const STT_MODEL = 'openai/whisper-large-v3'
const DEFAULT_ANALYSIS_MODEL = 'GigaChat/GigaChat-3-Pro'
const LEGAL_BASES = new Set(['consent', 'contract', 'legitimate_interest'])
const AUDIO_TYPES = new Set(['audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/m4a', 'audio/wav', 'audio/x-wav', 'audio/webm', 'video/mp4'])

type CallState = 'recording_available' | 'transcribing' | 'analyzing' | 'succeeded' | 'failed'
type Segment = { start: number; end: number; text: string }
type Analysis = {
  summary: string
  outcome: 'won' | 'lost' | 'follow_up' | 'unknown'
  objections: Array<{ text: string; evidence: { start: number; end: number; quote: string } | null }>
  nextStep: { text: string; evidence: { start: number; end: number; quote: string } | null } | null
  risks: string[]
}
type CallRow = {
  id: string; workspace_id: string; owner_user_id: string; external_call_id: string; connection_id: string | null
  file_name: string; mime_type: string; recording_bytes: Uint8Array | null; recording_sha256: string; recording_size: number
  state: CallState; attempts: number; next_attempt_at: Date; lease_owner: string | null; lease_expires_at: Date | null
  transcript: string | null; transcript_language: string | null; transcript_segments: Segment[] | null; analysis: Analysis | null
  error_code: string | null; legal_basis: string; notice_confirmed_at: Date; retention_days: number; delete_after: Date
  created_at: Date; updated_at: Date; completed_at: Date | null
}

function rows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  const value = result as { rows?: T[] }
  return Array.isArray(value?.rows) ? value.rows : []
}
function iso(value: Date | string | null | undefined) { return value ? new Date(value).toISOString() : null }
function dto(row: CallRow, detail = false) {
  return {
    id: row.id,
    externalCallId: row.external_call_id,
    connectionId: row.connection_id,
    fileName: row.file_name,
    recordingSha256: row.recording_sha256,
    recordingSize: row.recording_size,
    state: row.state,
    attempts: row.attempts,
    transcriptLanguage: row.transcript_language,
    ...(detail ? { transcript: row.transcript, transcriptSegments: row.transcript_segments, analysis: row.analysis } : {}),
    errorCode: row.error_code,
    legalBasis: row.legal_basis,
    retentionDays: row.retention_days,
    deleteAfter: iso(row.delete_after),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    completedAt: iso(row.completed_at),
  }
}

export class CallAnalysisStore {
  constructor(private readonly db: AeraDatabase) {}
  async insert(input: { id: string; workspaceId: string; ownerUserId: string; externalCallId: string; connectionId: string | null; fileName: string; mimeType: string; bytes: Uint8Array; sha256: string; legalBasis: string; retentionDays: number; now: Date }) {
    const deleteAfter = new Date(input.now.getTime() + input.retentionDays * 86_400_000)
    const result = await this.db.execute(sql`
      INSERT INTO call_analysis_jobs (id, workspace_id, owner_user_id, external_call_id, connection_id, file_name, mime_type, recording_bytes, recording_sha256, recording_size, state, next_attempt_at, legal_basis, notice_confirmed_at, retention_days, delete_after, created_at, updated_at)
      VALUES (${input.id}, ${input.workspaceId}, ${input.ownerUserId}, ${input.externalCallId}, ${input.connectionId}, ${input.fileName}, ${input.mimeType}, ${Buffer.from(input.bytes)}, ${input.sha256}, ${input.bytes.byteLength}, 'recording_available', ${input.now}, ${input.legalBasis}, ${input.now}, ${input.retentionDays}, ${deleteAfter}, ${input.now}, ${input.now})
      ON CONFLICT (workspace_id, external_call_id) DO NOTHING RETURNING *`)
    return rows<CallRow>(result)[0] ?? null
  }
  async list(workspaceId: string) { return rows<CallRow>(await this.db.execute(sql`SELECT * FROM call_analysis_jobs WHERE workspace_id=${workspaceId} ORDER BY created_at DESC LIMIT 100`)) }
  async get(workspaceId: string, id: string) { return rows<CallRow>(await this.db.execute(sql`SELECT * FROM call_analysis_jobs WHERE workspace_id=${workspaceId} AND id=${id} LIMIT 1`))[0] ?? null }
  async remove(workspaceId: string, id: string) { return rows(await this.db.execute(sql`DELETE FROM call_analysis_jobs WHERE workspace_id=${workspaceId} AND id=${id} RETURNING id`)).length > 0 }
  async purgeExpired(now: Date) { return rows(await this.db.execute(sql`DELETE FROM call_analysis_jobs WHERE delete_after <= ${now} RETURNING id`)).length }
  async claim(now: Date, owner: string) {
    const leaseUntil = new Date(now.getTime() + 120_000)
    const result = await this.db.execute(sql`
      WITH candidate AS (
        SELECT id FROM call_analysis_jobs
        WHERE state IN ('recording_available','transcribing','analyzing') AND next_attempt_at <= ${now}
          AND (lease_expires_at IS NULL OR lease_expires_at <= ${now})
        ORDER BY next_attempt_at, created_at FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE call_analysis_jobs j SET lease_owner=${owner}, lease_expires_at=${leaseUntil}, attempts=j.attempts+1, updated_at=${now}
      FROM candidate c WHERE j.id=c.id RETURNING j.*`)
    return rows<CallRow>(result)[0] ?? null
  }
  async startTranscribing(id: string, owner: string, now: Date) { await this.db.execute(sql`UPDATE call_analysis_jobs SET state='transcribing', updated_at=${now} WHERE id=${id} AND lease_owner=${owner}`) }
  async transcript(id: string, owner: string, now: Date, text: string, language: string | null, segments: Segment[]) {
    await this.db.execute(sql`UPDATE call_analysis_jobs SET state='analyzing', transcript=${text}, transcript_language=${language}, transcript_segments=${JSON.stringify(segments)}::jsonb, recording_bytes=NULL, error_code=NULL, next_attempt_at=${now}, lease_owner=NULL, lease_expires_at=NULL, updated_at=${now} WHERE id=${id} AND lease_owner=${owner}`)
  }
  async complete(id: string, owner: string, now: Date, analysis: Analysis) {
    await this.db.execute(sql`UPDATE call_analysis_jobs SET state='succeeded', analysis=${JSON.stringify(analysis)}::jsonb, error_code=NULL, completed_at=${now}, lease_owner=NULL, lease_expires_at=NULL, updated_at=${now} WHERE id=${id} AND lease_owner=${owner}`)
  }
  async retry(id: string, owner: string, now: Date, attempts: number, code: string) {
    const exhausted = attempts >= MAX_ATTEMPTS
    const next = new Date(now.getTime() + Math.min(60 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1)))
    await this.db.execute(sql`UPDATE call_analysis_jobs SET state=${exhausted ? 'failed' : sql`state`}, error_code=${exhausted ? 'RETRY_EXHAUSTED' : code}, next_attempt_at=${next}, lease_owner=NULL, lease_expires_at=NULL, updated_at=${now}, completed_at=${exhausted ? now : null} WHERE id=${id} AND lease_owner=${owner}`)
  }
  async fail(id: string, owner: string, now: Date, code: string) { await this.db.execute(sql`UPDATE call_analysis_jobs SET state='failed', error_code=${code}, recording_bytes=NULL, lease_owner=NULL, lease_expires_at=NULL, updated_at=${now}, completed_at=${now} WHERE id=${id} AND lease_owner=${owner}`) }
}

export class CloudRuCallAi {
  constructor(private readonly apiKey: string, private readonly analysisModel = DEFAULT_ANALYSIS_MODEL, private readonly fetcher: typeof fetch = fetch) {}
  async transcribe(row: CallRow): Promise<{ text: string; language: string | null; segments: Segment[] }> {
    if (!row.recording_bytes) throw new Error('RECORDING_MISSING')
    const form = new FormData()
    form.set('model', STT_MODEL)
    form.set('response_format', 'verbose_json')
    form.set('file', new Blob([row.recording_bytes], { type: row.mime_type }), row.file_name)
    const response = await this.fetcher(`${CLOUDRU_BASE}/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${this.apiKey}` }, body: form, signal: AbortSignal.timeout(120_000) })
    if (!response.ok) throw new Error(response.status === 429 || response.status >= 500 ? 'STT_RETRYABLE' : `STT_HTTP_${response.status}`)
    const body = await response.json() as { text?: unknown; language?: unknown; segments?: Array<{ start?: unknown; end?: unknown; text?: unknown }> }
    if (typeof body.text !== 'string' || !body.text.trim()) throw new Error('STT_EMPTY')
    const segments = Array.isArray(body.segments) ? body.segments.flatMap((s) => typeof s.start === 'number' && typeof s.end === 'number' && typeof s.text === 'string' ? [{ start: s.start, end: s.end, text: s.text }] : []) : []
    return { text: body.text.trim(), language: typeof body.language === 'string' ? body.language : null, segments }
  }
  async analyze(transcript: string, segments: Segment[]): Promise<Analysis> {
    const response = await this.fetcher(`${CLOUDRU_BASE}/chat/completions`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(90_000),
      body: JSON.stringify({ model: this.analysisModel, temperature: 0.1, response_format: { type: 'json_object' }, messages: [
        { role: 'system', content: 'Analyze a sales call. Return only JSON with summary, outcome (won|lost|follow_up|unknown), objections [{text,evidence:{start,end,quote}|null}], nextStep {text,evidence}|null, risks [string]. Never invent evidence; evidence must be supported by transcript timestamps, otherwise null.' },
        { role: 'user', content: JSON.stringify({ transcript, segments }) },
      ] }),
    })
    if (!response.ok) throw new Error(response.status === 429 || response.status >= 500 ? 'LLM_RETRYABLE' : `LLM_HTTP_${response.status}`)
    const body = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> }
    const content = body.choices?.[0]?.message?.content
    if (typeof content !== 'string') throw new Error('LLM_EMPTY')
    const value = JSON.parse(content) as Partial<Analysis>
    if (typeof value.summary !== 'string' || !['won','lost','follow_up','unknown'].includes(String(value.outcome)) || !Array.isArray(value.objections) || !Array.isArray(value.risks)) throw new Error('LLM_INVALID')
    return value as Analysis
  }
}

export function startCallAnalysisScheduler(input: { store: CallAnalysisStore; ai?: CloudRuCallAi; now?: () => Date; intervalMs?: number }) {
  const now = input.now ?? (() => new Date())
  const owner = `call-worker-${randomUUID()}`
  let stopped = false, inFlight: Promise<void> | null = null
  const sweep = async () => {
    await input.store.purgeExpired(now())
    if (!input.ai) return
    const row = await input.store.claim(now(), owner)
    if (!row) return
    try {
      if (row.state === 'recording_available' || row.state === 'transcribing') {
        await input.store.startTranscribing(row.id, owner, now())
        const transcript = await input.ai.transcribe(row)
        await input.store.transcript(row.id, owner, now(), transcript.text, transcript.language, transcript.segments)
        return
      }
      if (row.state === 'analyzing') {
        if (!row.transcript) return input.store.fail(row.id, owner, now(), 'TRANSCRIPT_MISSING')
        const analysis = await input.ai.analyze(row.transcript, row.transcript_segments ?? [])
        await input.store.complete(row.id, owner, now(), analysis)
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : 'UNKNOWN'
      const permanent = /^(RECORDING_MISSING|STT_HTTP_4|STT_EMPTY|LLM_HTTP_4|LLM_INVALID|LLM_EMPTY)/.test(code) && !code.includes('429')
      if (permanent) await input.store.fail(row.id, owner, now(), code)
      else await input.store.retry(row.id, owner, now(), row.attempts, code)
    }
  }
  const tick = () => { if (stopped || inFlight) return; inFlight = sweep().finally(() => { inFlight = null }) }
  const first = setTimeout(tick, 2_000); first.unref()
  const timer = setInterval(tick, input.intervalMs ?? 10_000); timer.unref()
  return { sweep, stop: async () => { stopped = true; clearTimeout(first); clearInterval(timer); if (inFlight) await inFlight } }
}

export function registerCallAnalysisRoutes(app: Hono<Env>, deps: { auth: AuthService; tenants: TenantStore; store: CallAnalysisStore; enabled: boolean; now?: () => Date }) {
  const now = deps.now ?? (() => new Date())
  const access = async (c: Context<Env>, permission: 'records.read' | 'records.write') => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.tenants.listMemberships(userId)).find((m) => m.workspaceId === workspaceId && m.status === 'active')
    if (!membership || !workspaceRoleHasPermission(membership.role, permission)) throw new HttpError(membership ? 403 : 404, membership ? 'PERMISSION_DENIED' : 'WORKSPACE_NOT_FOUND', membership ? 'errors.forbidden' : 'errors.workspaceNotFound')
    return { userId, workspaceId, repo: await deps.tenants.forWorkspace(workspaceId) }
  }
  app.get('/workspaces/:workspaceId/call-analysis', async (c) => { const ctx = await access(c, 'records.read'); return c.json({ enabled: deps.enabled, items: (await deps.store.list(ctx.workspaceId)).map((r) => dto(r)) }) })
  app.get('/workspaces/:workspaceId/call-analysis/:id', async (c) => { const ctx = await access(c, 'records.read'); const row = await deps.store.get(ctx.workspaceId, c.req.param('id')); if (!row) throw new HttpError(404, 'CALL_ANALYSIS_NOT_FOUND', 'errors.notFound'); return c.json({ enabled: deps.enabled, item: dto(row, true) }) })
  app.post('/workspaces/:workspaceId/call-analysis', async (c) => {
    const ctx = await access(c, 'records.write')
    if (!deps.enabled) throw new HttpError(422, 'CALL_ANALYSIS_UNAVAILABLE', 'errors.validation')
    const form = await c.req.formData().catch(() => null)
    const file = form?.get('recording')
    const externalCallId = String(form?.get('externalCallId') ?? '').trim()
    const connectionId = String(form?.get('connectionId') ?? '').trim() || null
    const legalBasis = String(form?.get('legalBasis') ?? '').trim()
    const retentionDays = Number(form?.get('retentionDays') ?? 30)
    const noticeConfirmed = String(form?.get('noticeConfirmed') ?? '') === 'true'
    if (!(file instanceof File) || file.size < 1 || file.size > MAX_RECORDING_BYTES || !AUDIO_TYPES.has(file.type) || !externalCallId || externalCallId.length > 160 || !LEGAL_BASES.has(legalBasis) || !Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 90 || !noticeConfirmed) throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const bytes = new Uint8Array(await file.arrayBuffer())
    const row = await deps.store.insert({ id: `call_${randomUUID()}`, workspaceId: ctx.workspaceId, ownerUserId: ctx.userId, externalCallId, connectionId, fileName: file.name.slice(0, 180) || 'recording', mimeType: file.type, bytes, sha256: createHash('sha256').update(bytes).digest('hex'), legalBasis, retentionDays, now: now() })
    if (!row) throw new HttpError(409, 'CALL_ALREADY_EXISTS', 'errors.conflict')
    await ctx.repo.appendAudit({ id: `aud_${randomUUID()}`, actorId: ctx.userId, action: 'call_analysis_created' as never, targetType: 'call_analysis', targetId: row.id, at: now().toISOString(), details: { externalCallId, legalBasis, retentionDays } })
    return c.json({ item: dto(row, true) }, 201)
  })
  app.delete('/workspaces/:workspaceId/call-analysis/:id', async (c) => { const ctx = await access(c, 'records.write'); const id = c.req.param('id'); if (!(await deps.store.remove(ctx.workspaceId, id))) throw new HttpError(404, 'CALL_ANALYSIS_NOT_FOUND', 'errors.notFound'); await ctx.repo.appendAudit({ id: `aud_${randomUUID()}`, actorId: ctx.userId, action: 'call_analysis_deleted' as never, targetType: 'call_analysis', targetId: id, at: now().toISOString(), details: {} }); return c.body(null, 204) })
}
