import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { CommerceBookStore, CommerceBookTx, SellerProfile, SellerProfileStore } from '@aera/db'
import {
  effectiveQuoteStatus,
  workspaceRoleHasPermission,
  type Quote,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { cors } from 'hono/cors'
import type { CommerceCrmLinks } from './commerce-book'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { RateLimiter } from './rate-limit'

/**
 * «КП по ссылке»: a manager sends the client a link to the quote; AERA records when the client
 * opens it, and the client signs it on the page (простая электронная подпись: typed name, drawn
 * signature, explicit consent, time, IP and the hash of exactly what was shown) or declines.
 * Signing accepts the quote and writes its total onto the linked deal, like a manual «Принято».
 *
 * Links live in `workspace_documents` (collection `quote_share`, id = SHA-256 of the token), so
 * the token itself is never stored. Opens are counted by the page's script, not by the GET, so
 * messenger link previews do not look like the client.
 */

export const QUOTE_SHARE_COLLECTION = 'quote_share'
const LINK_DAYS = 60
const NAME_MAX = 120
const SIGNATURE_MAX = 150_000
const REASON_MAX = 500
const TOKEN = /^[A-Za-z0-9_-]{40,64}$/
const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/
const VIEW_LOG = 20

export type QuoteSignature = {
  name: string
  position: string | null
  /** The drawn signature as a PNG data URL. */
  image: string
  signedAt: string
  ip: string | null
  userAgent: string | null
  /** SHA-256 of the document exactly as the client saw it. */
  documentHash: string
  method: 'simple_electronic_signature'
}

export type QuoteShare = {
  id: string
  quoteId: string
  quoteNumber: number
  createdBy: string
  createdAt: string
  expiresAt: string
  views: number
  firstOpenedAt: string | null
  lastOpenedAt: string | null
  viewLog: Array<{ at: string; userAgent: string | null }>
  signature: QuoteSignature | null
  declined: { at: string; reason: string | null } | null
}

export type QuoteSignNotice = {
  workspaceId: string
  userId: string
  kind: 'opened' | 'signed' | 'declined'
  quoteId: string
  quoteNumber: number
  dealId: string | null
  buyerName: string
  /** Signer's name or the decline reason. */
  detail: string | null
}

export type QuoteSignDeps = {
  auth: AuthService
  store: Pick<TenantStore, 'listMemberships' | 'forWorkspace'>
  commerce: CommerceBookStore
  sellers?: SellerProfileStore
  crm?: CommerceCrmLinks
  /** Tells the quote owner (cabinet notification, push). Failures never break the client page. */
  notify?: (notice: QuoteSignNotice) => Promise<void>
  now?: () => Date
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

const clean = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null
  const text = [...value]
    .filter((char) => {
      const code = char.charCodeAt(0)
      return code > 31 && code !== 127
    })
    .join('')
    .trim()
  return text && text.length <= max ? text : null
}

const invalid = (fields: Record<string, string>) =>
  new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', fields)
const gone = () => new HttpError(404, 'QUOTE_LINK_NOT_FOUND', 'errors.notFound')

/** What the client sees, and what the signature's hash covers. */
function documentOf(quote: Quote, seller: SellerProfile | null, workspaceName: string) {
  return {
    number: quote.number,
    issueDate: quote.issueDate,
    validUntil: quote.validUntil,
    currency: quote.currency,
    taxMode: quote.taxMode,
    seller: {
      name: seller?.legalName ?? workspaceName,
      taxId: seller?.taxId ?? null,
      kpp: seller?.kpp ?? null,
      address: seller?.address ?? null,
      signer: seller?.signer ?? null,
      vatNote: seller?.vatNote ?? null,
    },
    buyer: { name: quote.buyer.name, taxId: quote.buyer.taxId, address: quote.buyer.address },
    notes: quote.notes,
    lines: quote.lines.map((line) => ({
      name: line.name,
      sku: line.sku,
      unit: line.unit,
      quantityMilli: line.quantityMilli,
      unitPriceMinor: line.unitPriceMinor,
      discountMinor: line.discountMinor,
      taxRateBp: line.taxRateBp,
      taxMinor: line.taxMinor,
      totalMinor: line.totalMinor,
    })),
    totals: quote.totals,
  }
}

export function documentHash(document: ReturnType<typeof documentOf>): string {
  return sha256(JSON.stringify(document))
}

/** The manager-facing summary of every link of one quote. */
export function shareSummary(shares: QuoteShare[]) {
  const opened = shares.map((item) => item.firstOpenedAt).filter((at): at is string => !!at)
  const last = shares.map((item) => item.lastOpenedAt).filter((at): at is string => !!at)
  const signed = shares.find((item) => item.signature)?.signature ?? null
  const declined = shares.find((item) => item.declined)?.declined ?? null
  return {
    links: shares.length,
    views: shares.reduce((sum, item) => sum + item.views, 0),
    firstOpenedAt: opened.sort()[0] ?? null,
    lastOpenedAt: last.sort().at(-1) ?? null,
    signed: signed
      ? {
          name: signed.name,
          position: signed.position,
          signedAt: signed.signedAt,
          documentHash: signed.documentHash,
        }
      : null,
    declined,
  }
}

export function registerQuoteSignRoutes(app: Hono<Env>, deps: QuoteSignDeps) {
  const now = deps.now ?? (() => new Date())
  const limiter = new RateLimiter(now, 60, 10 * 60_000)

  const access = async (c: Context<Env>, permission: WorkspacePermission) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId') ?? ''
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: permission })
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { userId, workspaceId, repo }
  }

  const sharesOf = async (repo: WorkspaceRepository, quoteId: string) =>
    (await repo.listWorkspaceDocuments(QUOTE_SHARE_COLLECTION))
      .map((item) => item.doc as unknown as QuoteShare)
      .filter((item) => item.quoteId === quoteId)

  const writeShare = (repo: WorkspaceRepository, share: QuoteShare) =>
    repo.putWorkspaceDocument({
      workspaceId: repo.workspaceId,
      collection: QUOTE_SHARE_COLLECTION,
      id: share.id,
      doc: share as unknown as Record<string, unknown>,
      createdAt: share.createdAt,
      updatedAt: now().toISOString(),
    })

  const today = (timezone: string) => {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(now())
    } catch {
      return now().toISOString().slice(0, 10)
    }
  }

  const tell = async (notice: QuoteSignNotice) => {
    try {
      await deps.notify?.(notice)
    } catch {
      // The client already sees the result; a missed notification must not undo it.
    }
  }

  // --- Cabinet ------------------------------------------------------------------------------

  const base = '/workspaces/:workspaceId/commerce/quotes/:quoteId'

  /** Creates a client link; a draft is sent first (status «Отправлено», today's date). */
  app.post(`${base}/share`, async (c) => {
    const { userId, workspaceId, repo } = await access(c, 'commerce.write')
    const workspace = await repo.getWorkspace()
    const quoteId = c.req.param('quoteId') ?? ''
    const at = now().toISOString()
    const day = today(workspace.timezone)
    const quote = await deps.commerce.transact(workspaceId, async (tx: CommerceBookTx) => {
      const current = await tx.get('quote', quoteId)
      if (!current) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
      if (current.status === 'draft') {
        if (current.lines.length === 0)
          throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { lines: 'REQUIRED' })
        const next: Quote = {
          ...current,
          status: 'sent',
          issueDate: day,
          version: current.version + 1,
          updatedAt: at,
        }
        if (!(await tx.update('quote', next, current.version)))
          throw new HttpError(409, 'VERSION_CONFLICT', 'errors.conflict')
        await tx.audit({
          id: `cae_${randomUUID().replaceAll('-', '')}`,
          at,
          actorId: userId,
          origin: 'user',
          correlationId: c.get('requestId') ?? randomUUID(),
          action: 'sent',
          objectType: 'quote',
          objectId: next.id,
          before: current as unknown as Record<string, unknown>,
          after: next as unknown as Record<string, unknown>,
        })
        return next
      }
      const status = effectiveQuoteStatus(current, day)
      if (status !== 'sent' && status !== 'accepted')
        throw new HttpError(409, 'QUOTE_NOT_SHAREABLE', 'errors.conflict', { status })
      return current
    })
    const token = randomBytes(32).toString('base64url')
    const share: QuoteShare = {
      id: sha256(token),
      quoteId,
      quoteNumber: quote.number,
      createdBy: userId,
      createdAt: at,
      expiresAt: new Date(now().getTime() + LINK_DAYS * 86_400_000).toISOString(),
      views: 0,
      firstOpenedAt: null,
      lastOpenedAt: null,
      viewLog: [],
      signature: null,
      declined: null,
    }
    await writeShare(repo, share)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: userId,
      action: 'lifecycle_changed',
      targetType: 'quote_share',
      targetId: quoteId,
      at,
      details: { quoteNumber: quote.number },
    })
    return c.json(
      {
        token,
        path: `/q/${workspaceId}/${token}`,
        expiresAt: share.expiresAt,
        status: quote.status,
        summary: shareSummary(await sharesOf(repo, quoteId)),
      },
      201,
    )
  })

  app.get(`${base}/share`, async (c) => {
    const { repo } = await access(c, 'commerce.read')
    return c.json({ summary: shareSummary(await sharesOf(repo, c.req.param('quoteId') ?? '')) })
  })

  /** The signature itself (image included) for the signed document in the cabinet. */
  app.get(`${base}/signature`, async (c) => {
    const { repo } = await access(c, 'commerce.read')
    const signed = (await sharesOf(repo, c.req.param('quoteId') ?? '')).find(
      (item) => item.signature,
    )
    if (!signed?.signature) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return c.json({ signature: signed.signature })
  })

  // --- Client page --------------------------------------------------------------------------

  app.use('/public/quotes/*', cors({ origin: '*', allowMethods: ['GET', 'POST'], maxAge: 86_400 }))

  const opened = async (c: Context<Env>) => {
    const workspaceId = c.req.param('workspaceId') ?? ''
    const token = c.req.param('token') ?? ''
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(workspaceId) || !TOKEN.test(token)) throw gone()
    if (!limiter.allow(`${workspaceId}:${token.slice(0, 12)}`))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    let repo: WorkspaceRepository
    try {
      repo = await deps.store.forWorkspace(workspaceId)
    } catch {
      throw gone()
    }
    const workspace = await repo.getWorkspace().catch(() => null)
    if (!workspace || (workspace.status ?? 'active') !== 'active') throw gone()
    const id = sha256(token)
    const found = await repo.getWorkspaceDocument(QUOTE_SHARE_COLLECTION, id)
    const share = found?.doc as unknown as QuoteShare | undefined
    if (
      !share ||
      share.id.length !== id.length ||
      !timingSafeEqual(Buffer.from(share.id), Buffer.from(id))
    )
      throw gone()
    if (share.expiresAt < now().toISOString() && !share.signature) throw gone()
    const quote = await deps.commerce.get(workspaceId, 'quote', share.quoteId)
    if (!quote) throw gone()
    const seller = (await deps.sellers?.get(workspaceId)) ?? null
    const document = documentOf(quote, seller, workspace.name)
    return {
      workspaceId,
      repo,
      share,
      quote,
      document,
      hash: documentHash(document),
      status: effectiveQuoteStatus(quote, today(workspace.timezone)),
      locale: workspace.locale,
    }
  }

  const view = (found: Awaited<ReturnType<typeof opened>>) => ({
    document: found.document,
    documentHash: found.hash,
    status: found.status,
    locale: found.locale,
    signature: found.share.signature
      ? {
          name: found.share.signature.name,
          position: found.share.signature.position,
          image: found.share.signature.image,
          signedAt: found.share.signature.signedAt,
          documentHash: found.share.signature.documentHash,
        }
      : null,
    declined: found.share.declined,
  })

  app.get('/public/quotes/:workspaceId/:token', async (c) => {
    c.header('cache-control', 'no-store')
    return c.json(view(await opened(c)))
  })

  app.post('/public/quotes/:workspaceId/:token/opened', async (c) => {
    const found = await opened(c)
    const at = now().toISOString()
    const first = found.share.firstOpenedAt === null
    const share: QuoteShare = {
      ...found.share,
      views: found.share.views + 1,
      firstOpenedAt: found.share.firstOpenedAt ?? at,
      lastOpenedAt: at,
      viewLog: [
        ...found.share.viewLog,
        { at, userAgent: clean(c.req.header('user-agent'), 300) },
      ].slice(-VIEW_LOG),
    }
    await writeShare(found.repo, share)
    if (first)
      await tell({
        workspaceId: found.workspaceId,
        userId: found.quote.ownerId,
        kind: 'opened',
        quoteId: found.quote.id,
        quoteNumber: found.quote.number,
        dealId: found.quote.dealId,
        buyerName: found.quote.buyer.name,
        detail: null,
      })
    return c.json({ ok: true })
  })

  const clientIp = (c: Context<Env>) =>
    clean(c.req.header('x-real-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0], 64)

  app.post('/public/quotes/:workspaceId/:token/sign', async (c) => {
    const found = await opened(c)
    const body = await jsonObject(c)
    const name = clean(body['name'], NAME_MAX)
    const position = clean(body['position'], NAME_MAX)
    const image = typeof body['signature'] === 'string' ? body['signature'] : ''
    const problems: Record<string, string> = {}
    if (!name || name.length < 3) problems['name'] = 'REQUIRED'
    if (!image || image.length > SIGNATURE_MAX || !PNG_DATA_URL.test(image))
      problems['signature'] = image.length > SIGNATURE_MAX ? 'TOO_LARGE' : 'REQUIRED'
    if (body['consent'] !== true) problems['consent'] = 'REQUIRED'
    if (body['documentHash'] !== found.hash) problems['documentHash'] = 'CHANGED'
    if (Object.keys(problems).length) throw invalid(problems)
    if (found.share.signature || found.status === 'accepted')
      throw new HttpError(409, 'QUOTE_ALREADY_SIGNED', 'errors.conflict')
    if (found.status !== 'sent')
      throw new HttpError(409, 'QUOTE_NOT_SIGNABLE', 'errors.conflict', { status: found.status })
    const at = now().toISOString()
    const correlationId = randomUUID()
    const accepted = await deps.commerce.transact(found.workspaceId, async (tx) => {
      const current = await tx.get('quote', found.quote.id)
      if (!current || current.status !== 'sent' || current.version !== found.quote.version)
        throw new HttpError(409, 'QUOTE_CHANGED', 'errors.conflict')
      const next: Quote = {
        ...current,
        status: 'accepted',
        version: current.version + 1,
        updatedAt: at,
      }
      if (!(await tx.update('quote', next, current.version)))
        throw new HttpError(409, 'QUOTE_CHANGED', 'errors.conflict')
      await tx.audit({
        id: `cae_${randomUUID().replaceAll('-', '')}`,
        at,
        actorId: `client:${name}`.slice(0, 200),
        origin: 'integration',
        correlationId,
        action: 'accepted',
        objectType: 'quote',
        objectId: next.id,
        before: current as unknown as Record<string, unknown>,
        after: {
          ...(next as unknown as Record<string, unknown>),
          signedBy: name,
          documentHash: found.hash,
        },
      })
      return next
    })
    const signature: QuoteSignature = {
      name: name!,
      position,
      image,
      signedAt: at,
      ip: clientIp(c),
      userAgent: clean(c.req.header('user-agent'), 300),
      documentHash: found.hash,
      method: 'simple_electronic_signature',
    }
    await writeShare(found.repo, { ...found.share, signature })
    if (accepted.dealId && deps.crm?.setDealAmountFromQuote)
      try {
        await deps.crm.setDealAmountFromQuote({
          workspaceId: found.workspaceId,
          dealId: accepted.dealId,
          amountMinor: accepted.totals.totalMinor,
          currency: accepted.currency,
          quoteId: accepted.id,
          correlationId,
        })
      } catch {
        // The signature stands; the deal amount can be set by hand.
      }
    await tell({
      workspaceId: found.workspaceId,
      userId: accepted.ownerId,
      kind: 'signed',
      quoteId: accepted.id,
      quoteNumber: accepted.number,
      dealId: accepted.dealId,
      buyerName: accepted.buyer.name,
      detail: name,
    })
    return c.json({
      ...view({ ...found, share: { ...found.share, signature }, status: 'accepted' }),
    })
  })

  app.post('/public/quotes/:workspaceId/:token/decline', async (c) => {
    const found = await opened(c)
    const body = await jsonObject(c).catch(() => ({}) as Record<string, unknown>)
    const reason = clean(body['reason'], REASON_MAX)
    if (found.status !== 'sent')
      throw new HttpError(409, 'QUOTE_NOT_SIGNABLE', 'errors.conflict', { status: found.status })
    const at = now().toISOString()
    await deps.commerce.transact(found.workspaceId, async (tx) => {
      const current = await tx.get('quote', found.quote.id)
      if (!current || current.status !== 'sent')
        throw new HttpError(409, 'QUOTE_CHANGED', 'errors.conflict')
      const next: Quote = {
        ...current,
        status: 'declined',
        version: current.version + 1,
        updatedAt: at,
      }
      if (!(await tx.update('quote', next, current.version)))
        throw new HttpError(409, 'QUOTE_CHANGED', 'errors.conflict')
      await tx.audit({
        id: `cae_${randomUUID().replaceAll('-', '')}`,
        at,
        actorId: 'client',
        origin: 'integration',
        correlationId: randomUUID(),
        action: 'declined',
        objectType: 'quote',
        objectId: next.id,
        before: current as unknown as Record<string, unknown>,
        after: { ...(next as unknown as Record<string, unknown>), reason },
      })
    })
    const declined = { at, reason }
    await writeShare(found.repo, { ...found.share, declined })
    await tell({
      workspaceId: found.workspaceId,
      userId: found.quote.ownerId,
      kind: 'declined',
      quoteId: found.quote.id,
      quoteNumber: found.quote.number,
      dealId: found.quote.dealId,
      buyerName: found.quote.buyer.name,
      detail: reason,
    })
    return c.json({
      ...view({ ...found, share: { ...found.share, declined }, status: 'declined' }),
    })
  })
}

/** Russian text of the owner's notification. */
export function quoteNoticeText(notice: QuoteSignNotice): { title: string; body: string } {
  const what = `КП №${notice.quoteNumber}${notice.buyerName ? ` для «${notice.buyerName}»` : ''}`
  if (notice.kind === 'opened')
    return { title: 'Клиент открыл КП', body: `${what} открыто клиентом.` }
  if (notice.kind === 'signed')
    return {
      title: 'КП подписано',
      body: `${what} подписано${notice.detail ? `: ${notice.detail}` : ''}. Сумма сделки обновлена.`,
    }
  return {
    title: 'Клиент отклонил КП',
    body: `${what} отклонено${notice.detail ? `. Причина: ${notice.detail}` : ''}.`,
  }
}
