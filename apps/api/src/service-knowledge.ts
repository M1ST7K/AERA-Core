/**
 * Service: knowledge base, public help center and NPS / CSAT surveys by personal link.
 * Team routes live under /workspaces/:id/service/…, public ones under /public/help and
 * /public/surveys. Public routes never reveal ids of the workspace, people or tickets.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type {
  ServiceDeskStore,
  ServiceKnowledgeStore,
  ServiceSurveyStore,
  StoredTicket,
} from '@aera/db'
import {
  aggregateFeedbackScore,
  DEFAULT_SURVEY_QUESTIONS,
  KB_LIMITS,
  KB_STATUSES,
  kbHelpfulShare,
  kbSearch,
  kbSlug,
  kbTerms,
  slaDeadlines,
  SURVEY_KINDS,
  SURVEY_LIMITS,
  surveyIsLow,
  surveyScoreValid,
  surveyTrend,
  workspaceRoleHasPermission,
  type KbArticle,
  type KbCategory,
  type KbStatus,
  type SurveyKind,
  type SurveyRequest,
  type SurveySettings,
  type WorkspacePermission,
  type WorkspaceRole,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { cors } from 'hono/cors'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { RateLimiter } from './rate-limit'

export type ServiceKnowledgeDeps = {
  auth: AuthService
  store: TenantStore
  desk: ServiceDeskStore
  kb: ServiceKnowledgeStore
  surveys: ServiceSurveyStore
  now?: () => Date
}

type Access = { workspaceId: string; actorId: string; role: WorkspaceRole; timeZone: string }

const invalid = (field: string, code = 'INVALID'): never => {
  throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [field]: code })
}
const notFound = (code = 'NOT_FOUND') => new HttpError(404, code, 'errors.notFound')

function isControl(char: string) {
  const code = char.charCodeAt(0)
  return (code <= 31 && code !== 10 && code !== 9) || code === 127
}

function textField(
  body: Record<string, unknown>,
  key: string,
  options: { max: number; required?: boolean; multiline?: boolean },
): string | undefined {
  const value = body[key]
  if (value === undefined) return options.required ? invalid(key, 'REQUIRED') : undefined
  if (typeof value !== 'string') return invalid(key)
  const clean = [...value].filter((char) => !isControl(char)).join('')
  const trimmed = options.multiline ? clean.trim() : clean.replace(/\s+/g, ' ').trim()
  if (!trimmed && options.required) return invalid(key, 'REQUIRED')
  if (trimmed.length > options.max) return invalid(key, 'TOO_LONG')
  return trimmed
}

function keywordsField(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > KB_LIMITS.keywords) return invalid('keywords')
  const words = value.map((item) => {
    if (typeof item !== 'string') return invalid('keywords')
    const trimmed = item.replace(/\s+/g, ' ').trim()
    if (!trimmed || trimmed.length > KB_LIMITS.keyword) return invalid('keywords')
    return trimmed
  })
  return [...new Set(words)]
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')
const TOKEN = /^[A-Za-z0-9_-]{20,80}$/
const SLUG = /^[a-z0-9-]{1,80}$/

function clientKey(c: Context<Env>): string {
  return (
    c.req.header('cf-connecting-ip') ??
    c.req.header('x-real-ip') ??
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
    'unknown'
  )
}

export function articleListDto(article: KbArticle) {
  return {
    id: article.id,
    categoryId: article.categoryId,
    title: article.title,
    slug: article.slug,
    summary: article.summary,
    status: article.status,
    keywords: article.keywords,
    views: article.views,
    helpfulYes: article.helpfulYes,
    helpfulNo: article.helpfulNo,
    helpfulShare: kbHelpfulShare(article),
    publishedAt: article.publishedAt,
    updatedAt: article.updatedAt,
    version: article.version,
  }
}

function articleDto(article: KbArticle) {
  return { ...articleListDto(article), body: article.body, createdAt: article.createdAt }
}

function categoryDto(category: KbCategory, articles: readonly KbArticle[]) {
  return {
    id: category.id,
    name: category.name,
    description: category.description,
    position: category.position,
    articles: articles.filter((item) => item.categoryId === category.id).length,
    published: articles.filter(
      (item) => item.categoryId === category.id && item.status === 'published',
    ).length,
  }
}

function publicArticle(article: KbArticle) {
  return {
    slug: article.slug,
    title: article.title,
    summary: article.summary,
    categoryId: article.categoryId,
    updatedAt: article.updatedAt,
  }
}

function settingsDto(settings: SurveySettings | undefined) {
  return {
    csatOnSolve: settings?.csatOnSolve ?? false,
    followUpLowScores: settings?.followUpLowScores ?? true,
    npsQuestion: settings?.npsQuestion ?? DEFAULT_SURVEY_QUESTIONS.nps,
    csatQuestion: settings?.csatQuestion ?? DEFAULT_SURVEY_QUESTIONS.csat,
  }
}

export function registerServiceKnowledgeRoutes(app: Hono<Env>, deps: ServiceKnowledgeDeps) {
  const now = deps.now ?? (() => new Date())
  const base = '/workspaces/:workspaceId/service'
  const publicReads = new RateLimiter(now, 120, 60_000)
  const publicWrites = new RateLimiter(now, 20, 60_000)

  const access = async (c: Context<Env>, permission: WorkspacePermission): Promise<Access> => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return {
      workspaceId,
      actorId: userId,
      role: membership.role,
      timeZone: workspace.timezone || 'UTC',
    }
  }

  const uniqueSlug = async (workspaceId: string, title: string, except?: string) => {
    const root = kbSlug(title)
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const slug = attempt ? `${root.slice(0, 74)}-${attempt + 1}` : root
      const found = await deps.kb.getArticleBySlug(workspaceId, slug)
      if (!found || found.id === except) return slug
    }
    return `${root.slice(0, 68)}-${randomBytes(4).toString('hex')}`
  }

  const categoryField = async (workspaceId: string, value: unknown): Promise<string | null> => {
    if (value === null) return null
    if (typeof value !== 'string') return invalid('categoryId')
    const categories = await deps.kb.listCategories(workspaceId)
    return categories.some((item) => item.id === value) ? value : invalid('categoryId', 'NOT_FOUND')
  }

  const helpCenterDto = async (workspaceId: string) => {
    const center = await deps.kb.getHelpCenter(workspaceId)
    return center
      ? { enabled: center.enabled, title: center.title, publicKey: center.publicKey }
      : { enabled: false, title: null, publicKey: null }
  }

  // Knowledge base (team)

  app.get(`${base}/kb`, async (c) => {
    const actor = await access(c, 'service.read')
    const [categories, articles] = await Promise.all([
      deps.kb.listCategories(actor.workspaceId),
      deps.kb.listArticles(actor.workspaceId),
    ])
    const q = c.req.query('q')?.trim().slice(0, 200)
    const listed = q ? kbSearch(articles, q, 100) : articles
    const totals = {
      articles: articles.length,
      published: articles.filter((item) => item.status === 'published').length,
      drafts: articles.filter((item) => item.status === 'draft').length,
      views: articles.reduce((sum, item) => sum + item.views, 0),
      helpfulShare: kbHelpfulShare({
        helpfulYes: articles.reduce((sum, item) => sum + item.helpfulYes, 0),
        helpfulNo: articles.reduce((sum, item) => sum + item.helpfulNo, 0),
      }),
    }
    return c.json({
      categories: categories.map((item) => categoryDto(item, articles)),
      articles: listed.map(articleListDto),
      totals,
      helpCenter: await helpCenterDto(actor.workspaceId),
      canEdit: workspaceRoleHasPermission(actor.role, 'service.work'),
      canManage: workspaceRoleHasPermission(actor.role, 'service.manage'),
    })
  })

  app.post(`${base}/kb/categories`, async (c) => {
    const actor = await access(c, 'service.manage')
    const body = await jsonObject(c)
    const name = textField(body, 'name', { max: KB_LIMITS.categoryName, required: true })!
    const description = textField(body, 'description', { max: KB_LIMITS.categoryDescription }) ?? ''
    const existing = await deps.kb.listCategories(actor.workspaceId)
    if (existing.length >= KB_LIMITS.categories)
      throw new HttpError(409, 'LIMIT_REACHED', 'errors.validation')
    const at = now().toISOString()
    const category: KbCategory = {
      id: `kbc_${randomUUID()}`,
      workspaceId: actor.workspaceId,
      name,
      description,
      position: existing.length ? Math.max(...existing.map((item) => item.position)) + 1 : 0,
      createdAt: at,
      updatedAt: at,
    }
    await deps.kb.saveCategory(category)
    return c.json({ category: categoryDto(category, []) }, 201)
  })

  app.patch(`${base}/kb/categories/:categoryId`, async (c) => {
    const actor = await access(c, 'service.manage')
    const body = await jsonObject(c)
    const found = (await deps.kb.listCategories(actor.workspaceId)).find(
      (item) => item.id === c.req.param('categoryId'),
    )
    if (!found) throw notFound('CATEGORY_NOT_FOUND')
    const name = textField(body, 'name', { max: KB_LIMITS.categoryName })
    if (name === '') invalid('name', 'REQUIRED')
    const description = textField(body, 'description', { max: KB_LIMITS.categoryDescription })
    const position = body['position']
    if (
      position !== undefined &&
      (!Number.isInteger(position) || (position as number) < 0 || (position as number) > 1000)
    )
      invalid('position')
    const next: KbCategory = {
      ...found,
      ...(name ? { name } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(position !== undefined ? { position: position as number } : {}),
      updatedAt: now().toISOString(),
    }
    await deps.kb.saveCategory(next)
    return c.json({ category: categoryDto(next, await deps.kb.listArticles(actor.workspaceId)) })
  })

  app.delete(`${base}/kb/categories/:categoryId`, async (c) => {
    const actor = await access(c, 'service.manage')
    if (!(await deps.kb.deleteCategory(actor.workspaceId, c.req.param('categoryId'))))
      throw notFound('CATEGORY_NOT_FOUND')
    return c.body(null, 204)
  })

  app.post(`${base}/kb/articles`, async (c) => {
    const actor = await access(c, 'service.work')
    const body = await jsonObject(c)
    const title = textField(body, 'title', { max: KB_LIMITS.title, required: true })!
    const summary = textField(body, 'summary', { max: KB_LIMITS.summary }) ?? ''
    const text = textField(body, 'body', { max: KB_LIMITS.body, multiline: true }) ?? ''
    const keywords = body['keywords'] === undefined ? [] : keywordsField(body['keywords'])
    const categoryId =
      body['categoryId'] === undefined
        ? null
        : await categoryField(actor.workspaceId, body['categoryId'])
    const status: KbStatus =
      body['status'] === undefined
        ? 'draft'
        : KB_STATUSES.includes(body['status'] as KbStatus)
          ? (body['status'] as KbStatus)
          : invalid('status')
    if (status === 'published' && !text) invalid('body', 'REQUIRED')
    if ((await deps.kb.listArticles(actor.workspaceId)).length >= KB_LIMITS.articles)
      throw new HttpError(409, 'LIMIT_REACHED', 'errors.validation')
    const at = now().toISOString()
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const article: KbArticle = {
        id: `kba_${randomUUID()}`,
        workspaceId: actor.workspaceId,
        categoryId,
        title,
        slug: await uniqueSlug(actor.workspaceId, title),
        summary,
        body: text,
        keywords,
        status,
        views: 0,
        helpfulYes: 0,
        helpfulNo: 0,
        authorId: actor.actorId,
        publishedAt: status === 'published' ? at : null,
        createdAt: at,
        updatedAt: at,
        version: 1,
      }
      if (await deps.kb.createArticle(article)) return c.json({ article: articleDto(article) }, 201)
    }
    throw new HttpError(409, 'SLUG_TAKEN', 'errors.validation')
  })

  app.get(`${base}/kb/articles/:articleId`, async (c) => {
    const actor = await access(c, 'service.read')
    const article = await deps.kb.getArticle(actor.workspaceId, c.req.param('articleId'))
    if (!article) throw notFound('ARTICLE_NOT_FOUND')
    return c.json({ article: articleDto(article) })
  })

  app.patch(`${base}/kb/articles/:articleId`, async (c) => {
    const actor = await access(c, 'service.work')
    const body = await jsonObject(c)
    for (const key of Object.keys(body))
      if (
        ![
          'version',
          'title',
          'summary',
          'body',
          'keywords',
          'categoryId',
          'status',
          'slug',
        ].includes(key)
      )
        invalid(key, 'UNSUPPORTED')
    const version = body['version']
    if (!Number.isInteger(version) || (version as number) < 1) invalid('version', 'REQUIRED')
    const article = await deps.kb.getArticle(actor.workspaceId, c.req.param('articleId'))
    if (!article) throw notFound('ARTICLE_NOT_FOUND')
    const title = textField(body, 'title', { max: KB_LIMITS.title })
    if (title === '') invalid('title', 'REQUIRED')
    const summary = textField(body, 'summary', { max: KB_LIMITS.summary })
    const text = textField(body, 'body', { max: KB_LIMITS.body, multiline: true })
    const keywords = body['keywords'] === undefined ? undefined : keywordsField(body['keywords'])
    const categoryId =
      body['categoryId'] === undefined
        ? undefined
        : await categoryField(actor.workspaceId, body['categoryId'])
    const status =
      body['status'] === undefined
        ? undefined
        : KB_STATUSES.includes(body['status'] as KbStatus)
          ? (body['status'] as KbStatus)
          : invalid('status')
    const slugRaw = body['slug']
    if (slugRaw !== undefined && (typeof slugRaw !== 'string' || !SLUG.test(slugRaw)))
      invalid('slug')
    const nextBody = text ?? article.body
    const nextStatus = status ?? article.status
    if (nextStatus === 'published' && !nextBody) invalid('body', 'REQUIRED')
    const at = now().toISOString()
    const result = await deps.kb.updateArticle(
      actor.workspaceId,
      article.id,
      version as number,
      {
        ...(title ? { title } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(text !== undefined ? { body: text } : {}),
        ...(keywords ? { keywords } : {}),
        ...(categoryId !== undefined ? { categoryId } : {}),
        ...(status ? { status } : {}),
        ...(typeof slugRaw === 'string' ? { slug: slugRaw } : {}),
        ...(nextStatus === 'published' && !article.publishedAt ? { publishedAt: at } : {}),
      },
      at,
    )
    if (result.kind === 'missing') throw notFound('ARTICLE_NOT_FOUND')
    if (result.kind === 'slug_taken') invalid('slug', 'TAKEN')
    if (result.kind === 'conflict')
      throw new HttpError(409, 'VERSION_CONFLICT', 'errors.versionConflict', {
        version: String(result.article.version),
      })
    return c.json({ article: articleDto((result as { article: KbArticle }).article) })
  })

  app.delete(`${base}/kb/articles/:articleId`, async (c) => {
    const actor = await access(c, 'service.manage')
    if (!(await deps.kb.deleteArticle(actor.workspaceId, c.req.param('articleId'))))
      throw notFound('ARTICLE_NOT_FOUND')
    return c.body(null, 204)
  })

  /** Published articles that match a ticket's subject and description, best first. */
  app.get(`${base}/tickets/:ticketId/suggested-articles`, async (c) => {
    const actor = await access(c, 'service.read')
    const ticket = await deps.desk.getTicket(actor.workspaceId, c.req.param('ticketId'))
    if (!ticket) throw notFound('TICKET_NOT_FOUND')
    const published = await deps.kb.listArticles(actor.workspaceId, 'published')
    const terms = kbTerms(
      `${ticket.subject} ${ticket.tags.join(' ')} ${ticket.description.slice(0, 2000)}`,
    )
    const items = terms.length ? kbSearch(published, terms.join(' '), 3) : []
    const center = await deps.kb.getHelpCenter(actor.workspaceId)
    return c.json({
      items: items.map(articleListDto),
      helpCenterKey: center?.enabled ? center.publicKey : null,
    })
  })

  app.put(`${base}/kb/help-center`, async (c) => {
    const actor = await access(c, 'service.manage')
    const body = await jsonObject(c)
    if (typeof body['enabled'] !== 'boolean') invalid('enabled', 'REQUIRED')
    const title = textField(body, 'title', { max: KB_LIMITS.helpCenterTitle })
    if (body['rotateKey'] !== undefined && typeof body['rotateKey'] !== 'boolean')
      invalid('rotateKey')
    const current = await deps.kb.getHelpCenter(actor.workspaceId)
    const workspace = await (await deps.store.forWorkspace(actor.workspaceId)).getWorkspace()
    await deps.kb.saveHelpCenter({
      workspaceId: actor.workspaceId,
      publicKey:
        current && body['rotateKey'] !== true
          ? current.publicKey
          : randomBytes(12).toString('base64url'),
      enabled: body['enabled'] as boolean,
      title: title || current?.title || workspace.name || 'Центр помощи',
      updatedAt: now().toISOString(),
    })
    return c.json({ helpCenter: await helpCenterDto(actor.workspaceId) })
  })

  // Public help center

  app.use(
    '/public/help/*',
    cors({ origin: '*', allowMethods: ['GET', 'POST'], allowHeaders: ['content-type'] }),
  )

  const openCenter = async (c: Context<Env>) => {
    const key = c.req.param('key') ?? ''
    if (!/^[A-Za-z0-9_-]{8,40}$/.test(key)) throw notFound()
    if (!publicReads.allow(`${clientKey(c)}|${key}`))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const center = await deps.kb.findHelpCenter(key)
    if (!center || !center.enabled) throw notFound()
    return center
  }

  app.get('/public/help/:key', async (c) => {
    const center = await openCenter(c)
    const [categories, articles] = await Promise.all([
      deps.kb.listCategories(center.workspaceId),
      deps.kb.listArticles(center.workspaceId, 'published'),
    ])
    const q = c.req.query('q')?.trim().slice(0, 200)
    const listed = q ? kbSearch(articles, q, 30) : articles
    return c.json({
      title: center.title,
      categories: categories
        .map((item) => ({
          id: item.id,
          name: item.name,
          description: item.description,
          articles: articles.filter((article) => article.categoryId === item.id).length,
        }))
        .filter((item) => item.articles > 0),
      articles: listed.map(publicArticle),
      query: q ?? null,
    })
  })

  app.get('/public/help/:key/articles/:slug', async (c) => {
    const center = await openCenter(c)
    const slug = c.req.param('slug')
    if (!SLUG.test(slug)) throw notFound()
    const article = await deps.kb.getArticleBySlug(center.workspaceId, slug)
    if (!article || article.status !== 'published') throw notFound()
    await deps.kb.countView(center.workspaceId, article.id)
    const categories = await deps.kb.listCategories(center.workspaceId)
    const published = await deps.kb.listArticles(center.workspaceId, 'published')
    const related = published
      .filter(
        (item) =>
          item.id !== article.id && item.categoryId && item.categoryId === article.categoryId,
      )
      .slice(0, 5)
    return c.json({
      title: center.title,
      article: { ...publicArticle(article), body: article.body },
      category: categories.find((item) => item.id === article.categoryId)?.name ?? null,
      related: related.map(publicArticle),
    })
  })

  app.post('/public/help/:key/articles/:slug/vote', async (c) => {
    const center = await openCenter(c)
    if (!publicWrites.allow(`${clientKey(c)}|vote`))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    if (typeof body['helpful'] !== 'boolean') invalid('helpful', 'REQUIRED')
    const slug = c.req.param('slug')
    const article = SLUG.test(slug)
      ? await deps.kb.getArticleBySlug(center.workspaceId, slug)
      : undefined
    if (!article || article.status !== 'published') throw notFound()
    await deps.kb.countVote(center.workspaceId, article.id, body['helpful'] as boolean)
    return c.json({ ok: true })
  })

  // Surveys (team)

  const createLink = async (input: {
    workspaceId: string
    kind: SurveyKind
    ticketId: string | null
    recipient: string | null
    createdBy: string | null
  }) => {
    const settings = settingsDto(await deps.surveys.getSettings(input.workspaceId))
    const token = randomBytes(24).toString('base64url')
    const at = now()
    const request: SurveyRequest = {
      id: `svr_${randomUUID()}`,
      workspaceId: input.workspaceId,
      kind: input.kind,
      tokenHash: hashToken(token),
      ticketId: input.ticketId,
      recipient: input.recipient,
      question: input.kind === 'nps' ? settings.npsQuestion : settings.csatQuestion,
      createdBy: input.createdBy,
      createdAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + SURVEY_LIMITS.ttlDays * 86_400_000).toISOString(),
      answeredAt: null,
      score: null,
      comment: null,
      feedbackId: null,
      followUpTicketId: null,
    }
    await deps.surveys.createRequest(request)
    return { request, token }
  }

  const requestDto = async (
    request: SurveyRequest,
    tickets: Map<string, StoredTicket | undefined>,
  ) => {
    const load = async (id: string | null) => {
      if (!id) return null
      if (!tickets.has(id)) tickets.set(id, await deps.desk.getTicket(request.workspaceId, id))
      const ticket = tickets.get(id)
      return ticket ? { id: ticket.id, number: ticket.number, subject: ticket.subject } : null
    }
    return {
      id: request.id,
      kind: request.kind,
      recipient: request.recipient,
      createdAt: request.createdAt,
      expiresAt: request.expiresAt,
      answeredAt: request.answeredAt,
      score: request.score,
      comment: request.comment,
      low: request.score !== null ? surveyIsLow(request.kind, request.score) : null,
      ticket: await load(request.ticketId),
      followUpTicket: await load(request.followUpTicketId),
    }
  }

  app.get(`${base}/surveys`, async (c) => {
    const actor = await access(c, 'service.read')
    const repo = await deps.store.forWorkspace(actor.workspaceId)
    const [settings, feedback, requests] = await Promise.all([
      deps.surveys.getSettings(actor.workspaceId),
      repo.customerLifecycle.listFeedback(),
      deps.surveys.listRequests(actor.workspaceId, 200),
    ])
    const at = now()
    const summary = Object.fromEntries(
      SURVEY_KINDS.map((kind) => {
        const answers = feedback.filter((item) => item.kind === kind)
        const last90 = answers.filter(
          (item) => Date.parse(item.respondedAt) >= at.getTime() - 90 * 86_400_000,
        )
        return [
          kind,
          {
            ...aggregateFeedbackScore(
              kind,
              last90.map((item) => item.score),
            ),
            allTime: answers.length,
            trend: surveyTrend(
              kind,
              answers.map((item) => ({ score: item.score, at: item.respondedAt })),
              at,
            ),
          },
        ]
      }),
    )
    const sent = requests.length
    const answered = requests.filter((item) => item.answeredAt).length
    const tickets = new Map<string, StoredTicket | undefined>()
    return c.json({
      settings: settingsDto(settings),
      summary,
      links: {
        sent,
        answered,
        responseRate: sent ? Math.round((answered / sent) * 100) : null,
      },
      responses: await Promise.all(
        requests
          .filter((item) => item.answeredAt)
          .slice(0, 100)
          .map((item) => requestDto(item, tickets)),
      ),
      waiting: await Promise.all(
        requests
          .filter((item) => !item.answeredAt && Date.parse(item.expiresAt) > at.getTime())
          .slice(0, 50)
          .map((item) => requestDto(item, tickets)),
      ),
      window: { days: 90 },
      canManage: workspaceRoleHasPermission(actor.role, 'service.manage'),
      canSend: workspaceRoleHasPermission(actor.role, 'service.work'),
      computedAt: at.toISOString(),
    })
  })

  app.put(`${base}/surveys/settings`, async (c) => {
    const actor = await access(c, 'service.manage')
    const body = await jsonObject(c)
    const current = settingsDto(await deps.surveys.getSettings(actor.workspaceId))
    for (const key of ['csatOnSolve', 'followUpLowScores'])
      if (body[key] !== undefined && typeof body[key] !== 'boolean') invalid(key)
    const npsQuestion = textField(body, 'npsQuestion', { max: SURVEY_LIMITS.question })
    const csatQuestion = textField(body, 'csatQuestion', { max: SURVEY_LIMITS.question })
    const settings: SurveySettings = {
      workspaceId: actor.workspaceId,
      csatOnSolve: (body['csatOnSolve'] as boolean | undefined) ?? current.csatOnSolve,
      followUpLowScores:
        (body['followUpLowScores'] as boolean | undefined) ?? current.followUpLowScores,
      npsQuestion: npsQuestion || current.npsQuestion,
      csatQuestion: csatQuestion || current.csatQuestion,
      updatedAt: now().toISOString(),
    }
    await deps.surveys.saveSettings(settings)
    return c.json({ settings: settingsDto(settings) })
  })

  app.post(`${base}/surveys/links`, async (c) => {
    const actor = await access(c, 'service.work')
    const body = await jsonObject(c)
    const kind = SURVEY_KINDS.includes(body['kind'] as SurveyKind)
      ? (body['kind'] as SurveyKind)
      : invalid('kind')
    const recipient = textField(body, 'recipient', { max: SURVEY_LIMITS.recipient }) || null
    let ticketId: string | null = null
    if (body['ticketId'] !== undefined && body['ticketId'] !== null) {
      if (typeof body['ticketId'] !== 'string') invalid('ticketId')
      const ticket = await deps.desk.getTicket(actor.workspaceId, body['ticketId'] as string)
      if (!ticket) throw notFound('TICKET_NOT_FOUND')
      ticketId = ticket.id
    }
    const { request, token } = await createLink({
      workspaceId: actor.workspaceId,
      kind,
      ticketId,
      recipient,
      createdBy: actor.actorId,
    })
    return c.json({ token, expiresAt: request.expiresAt, id: request.id, kind }, 201)
  })

  app.get(`${base}/tickets/:ticketId/surveys`, async (c) => {
    const actor = await access(c, 'service.read')
    const ticket = await deps.desk.getTicket(actor.workspaceId, c.req.param('ticketId'))
    if (!ticket) throw notFound('TICKET_NOT_FOUND')
    const tickets = new Map<string, StoredTicket | undefined>([[ticket.id, ticket]])
    const items = await deps.surveys.listForTicket(actor.workspaceId, ticket.id)
    return c.json({ items: await Promise.all(items.map((item) => requestDto(item, tickets))) })
  })

  // Public survey page

  app.use(
    '/public/surveys/*',
    cors({ origin: '*', allowMethods: ['GET', 'POST'], allowHeaders: ['content-type'] }),
  )

  const openSurvey = async (c: Context<Env>) => {
    const token = c.req.param('token') ?? ''
    if (!TOKEN.test(token)) throw notFound()
    if (!publicReads.allow(`${clientKey(c)}|survey`))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const request = await deps.surveys.findByToken(hashToken(token))
    if (!request) throw notFound()
    return request
  }

  app.get('/public/surveys/:token', async (c) => {
    const request = await openSurvey(c)
    const workspace = await (await deps.store.forWorkspace(request.workspaceId)).getWorkspace()
    return c.json({
      kind: request.kind,
      question: request.question,
      company: workspace.name,
      answered: request.answeredAt !== null,
      expired: request.answeredAt === null && Date.parse(request.expiresAt) <= now().getTime(),
    })
  })

  app.post('/public/surveys/:token', async (c) => {
    const request = await openSurvey(c)
    if (!publicWrites.allow(`${clientKey(c)}|survey`))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    if (request.answeredAt) throw new HttpError(409, 'ALREADY_ANSWERED', 'errors.validation')
    if (Date.parse(request.expiresAt) <= now().getTime())
      throw new HttpError(410, 'SURVEY_EXPIRED', 'errors.notFound')
    const body = await jsonObject(c)
    if (!surveyScoreValid(request.kind, body['score'])) invalid('score')
    const score = body['score'] as number
    const comment =
      textField(body, 'comment', { max: SURVEY_LIMITS.comment, multiline: true }) || null
    const at = now().toISOString()
    const feedbackId = `fb_${randomUUID()}`
    if (!(await deps.surveys.answer(request.id, { answeredAt: at, score, comment, feedbackId })))
      throw new HttpError(409, 'ALREADY_ANSWERED', 'errors.validation')
    const repo = await deps.store.forWorkspace(request.workspaceId)
    await repo.customerLifecycle.saveFeedback({
      id: feedbackId,
      kind: request.kind,
      score,
      ticketId: request.ticketId,
      subjectId: null,
      respondedAt: at,
    })
    const settings = settingsDto(await deps.surveys.getSettings(request.workspaceId))
    if (settings.followUpLowScores && surveyIsLow(request.kind, score)) {
      try {
        const ticketId = await followUpTicket(request, score, comment, at)
        if (ticketId) await deps.surveys.setFollowUp(request.id, ticketId)
      } catch (error) {
        console.error(
          '[service-surveys] follow-up ticket failed:',
          error instanceof Error ? error.message : 'unknown',
        )
      }
    }
    return c.json({ ok: true }, 201)
  })

  /** A low score opens a high-priority ticket so someone calls the client back. */
  const followUpTicket = async (
    request: SurveyRequest,
    score: number,
    comment: string | null,
    at: string,
  ): Promise<string | null> => {
    const origin = request.ticketId
      ? await deps.desk.getTicket(request.workspaceId, request.ticketId)
      : undefined
    const workspace = await (await deps.store.forWorkspace(request.workspaceId)).getWorkspace()
    const policy = (await deps.desk.listPolicies(request.workspaceId)).find(
      (item) => item.isDefault,
    )
    const due = policy
      ? slaDeadlines({
          createdAt: at,
          target: policy.targets.high,
          hours: policy.hours,
          timeZone: workspace.timezone || 'UTC',
          pausedMinutes: 0,
        })
      : null
    const scale = request.kind === 'nps' ? 10 : 5
    const label = request.kind === 'nps' ? 'NPS' : 'CSAT'
    const lines = [
      `Клиент поставил ${score} из ${scale} в опросе ${label}.`,
      request.recipient ? `Клиент: ${request.recipient}.` : null,
      origin ? `Обращение №${origin.number}: ${origin.subject}.` : null,
      comment ? `Комментарий клиента: «${comment}»` : 'Комментарий не оставлен.',
      'Свяжитесь с клиентом, выясните причину и закройте вопрос.',
    ].filter(Boolean)
    const id = `tkt_${randomUUID()}`
    const { ticket } = await deps.desk.createTicket(
      {
        id,
        workspaceId: request.workspaceId,
        subject:
          `Низкая оценка ${label}: ${score} из ${scale}${origin ? ` · №${origin.number}` : ''}`.slice(
            0,
            200,
          ),
        description: lines.join('\n'),
        status: origin?.assigneeUserId ? 'open' : 'new',
        priority: 'high',
        channel: 'web_form',
        assigneeUserId: origin?.assigneeUserId ?? null,
        contactId: origin?.contactId ?? null,
        companyId: origin?.companyId ?? null,
        sourceFormId: null,
        tags: [label],
        tagsOrigin: null,
        topicId: null,
        slaPolicyId: policy?.id ?? null,
        firstResponseDueAt: due?.firstResponseDueAt ?? null,
        resolutionDueAt: due?.resolutionDueAt ?? null,
        firstRespondedAt: null,
        solvedAt: null,
        closedAt: null,
        slaPausedAt: null,
        slaPausedMinutes: 0,
        createdBy: null,
        createdAt: at,
        updatedAt: at,
      },
      {
        id: `tke_${randomUUID()}`,
        workspaceId: request.workspaceId,
        ticketId: id,
        kind: 'created',
        actorId: null,
        origin: 'system',
        correlationId: request.id,
        body: null,
        data: { priority: 'high', channel: 'web_form', survey: request.kind, score },
        at,
      },
      `survey:${request.id}`,
    )
    return ticket.id
  }

  /** CSAT on solve: one link per ticket, created when it is solved the first time. */
  const onSolved = async (input: {
    workspaceId: string
    ticket: StoredTicket
    actorId: string
  }): Promise<{ token: string; expiresAt: string } | null> => {
    const settings = await deps.surveys.getSettings(input.workspaceId)
    if (!settings?.csatOnSolve) return null
    const existing = await deps.surveys.listForTicket(input.workspaceId, input.ticket.id)
    if (existing.some((item) => item.kind === 'csat')) return null
    const { request, token } = await createLink({
      workspaceId: input.workspaceId,
      kind: 'csat',
      ticketId: input.ticket.id,
      recipient: null,
      createdBy: input.actorId,
    })
    // Only the hash is stored, so the link is shown once, right after solving.
    return { token, expiresAt: request.expiresAt }
  }

  return { onSolved }
}
