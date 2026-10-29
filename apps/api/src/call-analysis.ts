import { createHash, randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { AeraDatabase } from '@aera/db'
import { workspaceRoleHasPermission } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { sql } from 'drizzle-orm'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'
const MAX_BYTES = 25 * 1024 * 1024,
  MAX_ATTEMPTS = 5,
  BASE = 'https://foundation-models.api.cloud.ru/v1',
  STT = 'openai/whisper-large-v3',
  MODEL = 'GigaChat/GigaChat-3-Pro'
const LEGAL = new Set(['consent', 'contract', 'legitimate_interest']),
  AUDIO = new Set([
    'audio/mpeg',
    'audio/mp3',
    'audio/mp4',
    'audio/m4a',
    'audio/wav',
    'audio/x-wav',
    'audio/webm',
    'video/mp4',
  ])
type State = 'recording_available' | 'transcribing' | 'analyzing' | 'succeeded' | 'failed'
type Segment = { start: number; end: number; text: string }
type Evidence = { start: number; end: number; quote: string } | null
type Analysis = {
  summary: string
  outcome: 'won' | 'lost' | 'follow_up' | 'unknown'
  objections: Array<{ text: string; evidence: Evidence }>
  nextStep: { text: string; evidence: Evidence } | null
  risks: string[]
}
type Row = {
  id: string
  workspace_id: string
  owner_user_id: string
  external_call_id: string
  connection_id: string | null
  file_name: string
  mime_type: string
  recording_bytes: Uint8Array | null
  recording_sha256: string
  recording_size: number
  state: State
  attempts: number
  next_attempt_at: Date
  lease_owner: string | null
  lease_expires_at: Date | null
  transcript: string | null
  transcript_language: string | null
  transcript_segments: Segment[] | null
  analysis: Analysis | null
  error_code: string | null
  legal_basis: string
  notice_confirmed_at: Date
  retention_days: number
  delete_after: Date
  created_at: Date
  updated_at: Date
  completed_at: Date | null
}
const rows = <T>(r: unknown): T[] =>
  Array.isArray(r)
    ? (r as T[])
    : Array.isArray((r as { rows?: T[] })?.rows)
      ? (r as { rows: T[] }).rows
      : []
const iso = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString() : null)
const dto = (r: Row, d = false) => ({
  id: r.id,
  externalCallId: r.external_call_id,
  connectionId: r.connection_id,
  fileName: r.file_name,
  recordingSha256: r.recording_sha256,
  recordingSize: r.recording_size,
  state: r.state,
  attempts: r.attempts,
  transcriptLanguage: r.transcript_language,
  ...(d
    ? { transcript: r.transcript, transcriptSegments: r.transcript_segments, analysis: r.analysis }
    : {}),
  errorCode: r.error_code,
  legalBasis: r.legal_basis,
  retentionDays: r.retention_days,
  deleteAfter: iso(r.delete_after),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
  completedAt: iso(r.completed_at),
})
export class CallAnalysisStore {
  constructor(private db: AeraDatabase) {}
  async insert(i: {
    id: string
    workspaceId: string
    ownerUserId: string
    externalCallId: string
    connectionId: string | null
    fileName: string
    mimeType: string
    bytes: Uint8Array
    sha256: string
    legalBasis: string
    retentionDays: number
    now: Date
  }) {
    const del = new Date(i.now.getTime() + i.retentionDays * 86400000)
    return (
      rows<Row>(
        await this.db.execute(
          sql`INSERT INTO call_analysis_jobs (id,workspace_id,owner_user_id,external_call_id,connection_id,file_name,mime_type,recording_bytes,recording_sha256,recording_size,state,next_attempt_at,legal_basis,notice_confirmed_at,retention_days,delete_after,created_at,updated_at) VALUES (${i.id},${i.workspaceId},${i.ownerUserId},${i.externalCallId},${i.connectionId},${i.fileName},${i.mimeType},${Buffer.from(i.bytes)},${i.sha256},${i.bytes.byteLength},'recording_available',${iso(i.now)!},${i.legalBasis},${iso(i.now)!},${i.retentionDays},${iso(del)!},${iso(i.now)!},${iso(i.now)!}) ON CONFLICT (workspace_id,external_call_id) DO NOTHING RETURNING *`,
        ),
      )[0] ?? null
    )
  }
  async list(w: string) {
    return rows<Row>(
      await this.db.execute(
        sql`SELECT * FROM call_analysis_jobs WHERE workspace_id=${w} ORDER BY created_at DESC LIMIT 100`,
      ),
    )
  }
  async get(w: string, id: string) {
    return (
      rows<Row>(
        await this.db.execute(
          sql`SELECT * FROM call_analysis_jobs WHERE workspace_id=${w} AND id=${id} LIMIT 1`,
        ),
      )[0] ?? null
    )
  }
  async remove(w: string, id: string) {
    return (
      rows(
        await this.db.execute(
          sql`DELETE FROM call_analysis_jobs WHERE workspace_id=${w} AND id=${id} RETURNING id`,
        ),
      ).length > 0
    )
  }
  async purgeExpired(n: Date) {
    return rows(
      await this.db.execute(
        sql`DELETE FROM call_analysis_jobs WHERE delete_after<=${iso(n)!} RETURNING id`,
      ),
    ).length
  }
  async claim(n: Date, o: string) {
    const u = new Date(n.getTime() + 120000)
    return (
      rows<Row>(
        await this.db.execute(
          sql`WITH candidate AS (SELECT id FROM call_analysis_jobs WHERE state IN ('recording_available','transcribing','analyzing') AND next_attempt_at<=${iso(n)!} AND (lease_expires_at IS NULL OR lease_expires_at<=${iso(n)!}) ORDER BY next_attempt_at,created_at FOR UPDATE SKIP LOCKED LIMIT 1) UPDATE call_analysis_jobs j SET lease_owner=${o},lease_expires_at=${iso(u)!},attempts=j.attempts+1,updated_at=${iso(n)!} FROM candidate c WHERE j.id=c.id RETURNING j.*`,
        ),
      )[0] ?? null
    )
  }
  async startTranscribing(id: string, o: string, n: Date) {
    await this.db.execute(
      sql`UPDATE call_analysis_jobs SET state='transcribing',updated_at=${iso(n)!} WHERE id=${id} AND lease_owner=${o}`,
    )
  }
  async transcript(
    id: string,
    o: string,
    n: Date,
    text: string,
    lang: string | null,
    s: Segment[],
  ) {
    await this.db.execute(
      sql`UPDATE call_analysis_jobs SET state='analyzing',transcript=${text},transcript_language=${lang},transcript_segments=${JSON.stringify(s)}::jsonb,recording_bytes=NULL,error_code=NULL,next_attempt_at=${iso(n)!},lease_owner=NULL,lease_expires_at=NULL,updated_at=${iso(n)!} WHERE id=${id} AND lease_owner=${o}`,
    )
  }
  async complete(id: string, o: string, n: Date, a: Analysis) {
    await this.db.execute(
      sql`UPDATE call_analysis_jobs SET state='succeeded',analysis=${JSON.stringify(a)}::jsonb,error_code=NULL,completed_at=${iso(n)!},lease_owner=NULL,lease_expires_at=NULL,updated_at=${iso(n)!} WHERE id=${id} AND lease_owner=${o}`,
    )
  }
  async retry(id: string, o: string, n: Date, a: number, code: string) {
    const e = a >= MAX_ATTEMPTS,
      x = new Date(n.getTime() + Math.min(3600000, 30000 * 2 ** Math.max(0, a - 1)))
    await this.db.execute(
      sql`UPDATE call_analysis_jobs SET state=${e ? 'failed' : sql`state`},error_code=${e ? 'RETRY_EXHAUSTED' : code},next_attempt_at=${iso(x)!},lease_owner=NULL,lease_expires_at=NULL,updated_at=${iso(n)!},completed_at=${e ? iso(n) : null} WHERE id=${id} AND lease_owner=${o}`,
    )
  }
  async fail(id: string, o: string, n: Date, code: string) {
    await this.db.execute(
      sql`UPDATE call_analysis_jobs SET state='failed',error_code=${code},recording_bytes=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=${iso(n)!},completed_at=${iso(n)!} WHERE id=${id} AND lease_owner=${o}`,
    )
  }
}
export class CloudRuCallAi {
  constructor(
    private key: string,
    private model = MODEL,
    private fetcher: typeof fetch = fetch,
  ) {}
  async transcribe(r: Row) {
    if (!r.recording_bytes) throw new Error('RECORDING_MISSING')
    const f = new FormData()
    f.set('model', STT)
    f.set('response_format', 'verbose_json')
    f.set(
      'file',
      new Blob([new Uint8Array(r.recording_bytes).buffer as ArrayBuffer], { type: r.mime_type }),
      r.file_name,
    )
    const x = await this.fetcher(`${BASE}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.key}` },
      body: f,
      signal: AbortSignal.timeout(120000),
    })
    if (!x.ok)
      throw new Error(
        x.status === 429 || x.status >= 500 ? 'STT_RETRYABLE' : `STT_HTTP_${x.status}`,
      )
    const b = (await x.json()) as {
      text?: unknown
      language?: unknown
      segments?: Array<{ start?: unknown; end?: unknown; text?: unknown }>
    }
    if (typeof b.text !== 'string' || !b.text.trim()) throw new Error('STT_EMPTY')
    return {
      text: b.text.trim(),
      language: typeof b.language === 'string' ? b.language : null,
      segments: Array.isArray(b.segments)
        ? b.segments.flatMap((s) =>
            typeof s.start === 'number' && typeof s.end === 'number' && typeof s.text === 'string'
              ? [{ start: s.start, end: s.end, text: s.text }]
              : [],
          )
        : [],
    }
  }
  async analyze(t: string, s: Segment[]): Promise<Analysis> {
    const x = await this.fetcher(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.key}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(90000),
      body: JSON.stringify({
        model: this.model,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'Analyze a sales call. Return only JSON with summary, outcome (won|lost|follow_up|unknown), objections [{text,evidence:{start,end,quote}|null}], nextStep {text,evidence}|null, risks [string]. Never invent evidence; evidence must be supported by transcript timestamps, otherwise null.',
          },
          { role: 'user', content: JSON.stringify({ transcript: t, segments: s }) },
        ],
      }),
    })
    if (!x.ok)
      throw new Error(
        x.status === 429 || x.status >= 500 ? 'LLM_RETRYABLE' : `LLM_HTTP_${x.status}`,
      )
    const b = (await x.json()) as { choices?: Array<{ message?: { content?: unknown } }> },
      c = b.choices?.[0]?.message?.content
    if (typeof c !== 'string') throw new Error('LLM_EMPTY')
    const v = JSON.parse(c) as Partial<Analysis>
    if (
      typeof v.summary !== 'string' ||
      !['won', 'lost', 'follow_up', 'unknown'].includes(String(v.outcome)) ||
      !Array.isArray(v.objections) ||
      !Array.isArray(v.risks)
    )
      throw new Error('LLM_INVALID')
    return v as Analysis
  }
}
export function startCallAnalysisScheduler(i: {
  store: CallAnalysisStore
  ai?: CloudRuCallAi
  now?: () => Date
  intervalMs?: number
}) {
  const now = i.now ?? (() => new Date()),
    o = `call-worker-${randomUUID()}`
  let stopped = false,
    run: Promise<void> | null = null
  const sweep = async () => {
    await i.store.purgeExpired(now())
    if (!i.ai) return
    const r = await i.store.claim(now(), o)
    if (!r) return
    try {
      if (r.state === 'recording_available' || r.state === 'transcribing') {
        await i.store.startTranscribing(r.id, o, now())
        const t = await i.ai.transcribe(r)
        await i.store.transcript(r.id, o, now(), t.text, t.language, t.segments)
        return
      }
      if (r.state === 'analyzing') {
        if (!r.transcript) return i.store.fail(r.id, o, now(), 'TRANSCRIPT_MISSING')
        await i.store.complete(
          r.id,
          o,
          now(),
          await i.ai.analyze(r.transcript, r.transcript_segments ?? []),
        )
      }
    } catch (e) {
      const c = e instanceof Error ? e.message : 'UNKNOWN',
        p =
          /^(RECORDING_MISSING|STT_HTTP_4|STT_EMPTY|LLM_HTTP_4|LLM_INVALID|LLM_EMPTY)/.test(c) &&
          !c.includes('429')
      if (p) await i.store.fail(r.id, o, now(), c)
      else await i.store.retry(r.id, o, now(), r.attempts, c)
    }
  }
  const tick = () => {
      if (stopped || run) return
      run = sweep().finally(() => {
        run = null
      })
    },
    first = setTimeout(tick, 2000)
  first.unref()
  const timer = setInterval(tick, i.intervalMs ?? 10000)
  timer.unref()
  return {
    sweep,
    stop: async () => {
      stopped = true
      clearTimeout(first)
      clearInterval(timer)
      if (run) await run
    },
  }
}
export function registerCallAnalysisRoutes(
  app: Hono<Env>,
  d: {
    auth: AuthService
    tenants: TenantStore
    store: CallAnalysisStore
    enabled: boolean
    now?: () => Date
  },
) {
  const now = d.now ?? (() => new Date())
  const access = async (c: Context<Env>, p: 'records.read' | 'records.write') => {
    const { userId } = await d.auth.resolveAccess(bearer(c.req.header('authorization'))),
      w = c.req.param('workspaceId') ?? ''
    if (!w) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    const m = (await d.tenants.listMemberships(userId)).find(
      (x) => x.workspaceId === w && x.status === 'active',
    )
    if (!m || !workspaceRoleHasPermission(m.role, p))
      throw new HttpError(
        m ? 403 : 404,
        m ? 'PERMISSION_DENIED' : 'WORKSPACE_NOT_FOUND',
        m ? 'errors.forbidden' : 'errors.workspaceNotFound',
      )
    return { userId, workspaceId: w, repo: await d.tenants.forWorkspace(w) }
  }
  app.get('/workspaces/:workspaceId/call-analysis', async (c) => {
    const x = await access(c, 'records.read')
    return c.json({
      enabled: d.enabled,
      items: (await d.store.list(x.workspaceId)).map((r) => dto(r)),
    })
  })
  app.get('/workspaces/:workspaceId/call-analysis/:id', async (c) => {
    const x = await access(c, 'records.read'),
      id = c.req.param('id') ?? '',
      r = id ? await d.store.get(x.workspaceId, id) : null
    if (!r) throw new HttpError(404, 'CALL_ANALYSIS_NOT_FOUND', 'errors.notFound')
    return c.json({ enabled: d.enabled, item: dto(r, true) })
  })
  app.post('/workspaces/:workspaceId/call-analysis', async (c) => {
    const x = await access(c, 'records.write')
    if (!d.enabled) throw new HttpError(422, 'CALL_ANALYSIS_UNAVAILABLE', 'errors.validation')
    const f = await c.req.formData().catch(() => null),
      file = f?.get('recording'),
      external = String(f?.get('externalCallId') ?? '').trim(),
      connection = String(f?.get('connectionId') ?? '').trim() || null,
      legal = String(f?.get('legalBasis') ?? '').trim(),
      retention = Number(f?.get('retentionDays') ?? 30),
      notice = String(f?.get('noticeConfirmed') ?? '') === 'true'
    if (
      !(file instanceof File) ||
      file.size < 1 ||
      file.size > MAX_BYTES ||
      !AUDIO.has(file.type) ||
      !external ||
      external.length > 160 ||
      !LEGAL.has(legal) ||
      !Number.isInteger(retention) ||
      retention < 1 ||
      retention > 90 ||
      !notice
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const bytes = new Uint8Array(await file.arrayBuffer()),
      r = await d.store.insert({
        id: `call_${randomUUID()}`,
        workspaceId: x.workspaceId,
        ownerUserId: x.userId,
        externalCallId: external,
        connectionId: connection,
        fileName: file.name.slice(0, 180) || 'recording',
        mimeType: file.type,
        bytes,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        legalBasis: legal,
        retentionDays: retention,
        now: now(),
      })
    if (!r) throw new HttpError(409, 'CALL_ALREADY_EXISTS', 'errors.conflict')
    await x.repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: x.userId,
      action: 'call_analysis_created' as never,
      targetType: 'call_analysis',
      targetId: r.id,
      at: now().toISOString(),
      details: { externalCallId: external, legalBasis: legal, retentionDays: retention },
    })
    return c.json({ item: dto(r, true) }, 201)
  })
  app.delete('/workspaces/:workspaceId/call-analysis/:id', async (c) => {
    const x = await access(c, 'records.write'),
      id = c.req.param('id') ?? ''
    if (!id || !(await d.store.remove(x.workspaceId, id)))
      throw new HttpError(404, 'CALL_ANALYSIS_NOT_FOUND', 'errors.notFound')
    await x.repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: x.userId,
      action: 'call_analysis_deleted' as never,
      targetType: 'call_analysis',
      targetId: id,
      at: now().toISOString(),
      details: {},
    })
    return c.body(null, 204)
  })
}
