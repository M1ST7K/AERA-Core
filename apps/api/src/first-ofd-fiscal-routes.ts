import type { Context, Hono } from 'hono'
import type { WorkspacePermission, WorkspaceRole } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { DrizzleFiscalEvidenceStore } from '@aera/db'
import { FirstOfdError, FirstOfdFiscalReader, type FirstOfdTransport } from '@aera/integration-runtime'
import { HttpError, type Env } from './http'
import { RateLimiter } from './rate-limit'

const KEY = /^[a-f0-9]{64}$/
const ORG = /^(?:\d{10}(?:\.\d{9})?|\d{12})$/
const KKM = /^\d{1,32}$/
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/
const CONFIRMATION = 'I_AUTHORIZE_FISCAL_READ_ONLY_IMPORT'
const DAY_MS = 86_400_000

export type FirstOfdFiscalRouteDeps = {
  store: DrizzleFiscalEvidenceStore
  apiOrigin: string
  now: () => Date
  access: (c: Context<Env>, permission?: WorkspacePermission) =>
    Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>
  transport?: FirstOfdTransport
}

/** Explicit owner-only fiscal evidence access. OFF unless the API is configured. */
export function registerFirstOfdFiscalRoutes(app: Hono<Env>, deps: FirstOfdFiscalRouteDeps) {
  const limiter = new RateLimiter(deps.now, 5, 60_000)
  const base = '/workspaces/:workspaceId/fiscal/first-ofd'
  const owner = async (c: Context<Env>) => {
    const { repo, role } = await deps.access(c, 'integrations.manage')
    if (role !== 'owner')
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    return repo
  }

  app.post(base + '/import', async (c) => {
    const repo = await owner(c)
    if (!limiter.allow(repo.workspaceId + ':' + c.get('userId')))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const raw = await c.req.text()
    if (Buffer.byteLength(raw, 'utf8') > 8_192)
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'errors.validation')
    let payload: unknown
    try { payload = JSON.parse(raw) }
    catch { throw new HttpError(400, 'INVALID_JSON', 'errors.validation') }
    const input = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? payload as Record<string, unknown> : {}
    const { apiKey, organisationKey, kkmRegId, fromInsDate, toInsDate, confirmation } = input
    const from = typeof fromInsDate === 'string' ? Date.parse(fromInsDate) : NaN
    const to = typeof toInsDate === 'string' ? Date.parse(toInsDate) : NaN
    if (confirmation !== CONFIRMATION ||
      typeof apiKey !== 'string' || !apiKey.length || apiKey.length > 4_096 ||
      /[\u0000-\u001f\u007f]/.test(apiKey) ||
      typeof organisationKey !== 'string' || !ORG.test(organisationKey) ||
      typeof kkmRegId !== 'string' || !KKM.test(kkmRegId) ||
      typeof fromInsDate !== 'string' || !ISO.test(fromInsDate) ||
      typeof toInsDate !== 'string' || !ISO.test(toInsDate) ||
      !Number.isFinite(from) || !Number.isFinite(to) ||
      to <= from || to - from > 7 * DAY_MS ||
      to > deps.now().getTime() + 60_000)
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')

    let batch
    try {
      batch = await new FirstOfdFiscalReader(apiKey, deps.transport, deps.apiOrigin)
        .readDocuments({
          organisationKey, kkmRegId,
          fromInsDate: new Date(from), toInsDate: new Date(to),
        })
    } catch (error) {
      if (error instanceof FirstOfdError) {
        const denied = ['INVALID_CREDENTIALS', 'ACCESS_DENIED', 'NOMENCLATURE_NOT_GRANTED']
          .includes(error.code)
        throw new HttpError(
          denied ? 422 : error.code === 'INCOMPLETE_WINDOW' ? 409 : 503,
          error.code,
          denied ? 'errors.forbidden' : 'errors.providerUnavailable',
        )
      }
      throw error
    }
    const stored = await deps.store.upsertBatch({
      workspaceId: repo.workspaceId,
      organisationKey, kkmRegId,
      receipts: batch.receipts,
      importedAt: deps.now().toISOString(),
    })
    return c.json({
      sourceKey: stored.sourceKey,
      received: batch.receipts.length, stored: stored.stored,
      fromInsDate: batch.fromInsDate, toInsDate: batch.toInsDate,
      coverage: batch.coverage,
    })
  })

  app.get(base + '/receipts', async (c) => {
    const repo = await owner(c)
    const sourceKey = c.req.query('sourceKey')
    const cursor = c.req.query('cursor')
    const limit = Number(c.req.query('limit') ?? '100')
    if (sourceKey && !KEY.test(sourceKey) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
    try {
      return c.json(await deps.store.list({
        workspaceId: repo.workspaceId, limit,
        ...(sourceKey ? { sourceKey } : {}),
        ...(cursor ? { cursor } : {}),
      }))
    } catch {
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
    }
  })

  app.delete(base + '/:sourceKey', async (c) => {
    const repo = await owner(c)
    const sourceKey = c.req.param('sourceKey') ?? ''
    if (!KEY.test(sourceKey))
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
    return c.json({
      deleted: await deps.store.deleteSource(repo.workspaceId, sourceKey),
    })
  })
}
