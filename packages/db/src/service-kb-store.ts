import type {
  HelpCenter,
  KbArticle,
  KbCategory,
  KbStatus,
  SurveyRequest,
  SurveySettings,
} from '@aera/domain'
import { and, asc, desc, eq, sql } from 'drizzle-orm'
import {
  serviceHelpCenters,
  serviceKbArticles,
  serviceKbCategories,
  serviceSurveyRequests,
  serviceSurveySettings,
} from './service-schema'
import type { AeraDatabase } from './store'

export type KbArticlePatch = Partial<
  Pick<
    KbArticle,
    'categoryId' | 'title' | 'slug' | 'summary' | 'body' | 'keywords' | 'status' | 'publishedAt'
  >
>

export type KbArticleUpdate =
  | { kind: 'ok'; article: KbArticle }
  | { kind: 'missing' }
  | { kind: 'conflict'; article: KbArticle }
  | { kind: 'slug_taken' }

/** Knowledge base and help center storage. Every call is scoped to one workspace. */
export interface ServiceKnowledgeStore {
  listCategories(workspaceId: string): Promise<KbCategory[]>
  saveCategory(category: KbCategory): Promise<void>
  deleteCategory(workspaceId: string, categoryId: string): Promise<boolean>
  listArticles(workspaceId: string, status?: KbStatus): Promise<KbArticle[]>
  getArticle(workspaceId: string, articleId: string): Promise<KbArticle | undefined>
  getArticleBySlug(workspaceId: string, slug: string): Promise<KbArticle | undefined>
  /** false when the slug is already used by another article of the workspace. */
  createArticle(article: KbArticle): Promise<boolean>
  updateArticle(
    workspaceId: string,
    articleId: string,
    expectedVersion: number,
    patch: KbArticlePatch,
    at: string,
  ): Promise<KbArticleUpdate>
  deleteArticle(workspaceId: string, articleId: string): Promise<boolean>
  /** Counters change without a version bump, so an open editor never conflicts with a reader. */
  countView(workspaceId: string, articleId: string): Promise<void>
  countVote(workspaceId: string, articleId: string, helpful: boolean): Promise<void>
  getHelpCenter(workspaceId: string): Promise<HelpCenter | undefined>
  findHelpCenter(publicKey: string): Promise<HelpCenter | undefined>
  saveHelpCenter(center: HelpCenter): Promise<void>
}

export interface ServiceSurveyStore {
  getSettings(workspaceId: string): Promise<SurveySettings | undefined>
  saveSettings(settings: SurveySettings): Promise<void>
  createRequest(request: SurveyRequest): Promise<void>
  findByToken(tokenHash: string): Promise<SurveyRequest | undefined>
  /** Records the answer once; false when the link was already answered. */
  answer(
    id: string,
    patch: Pick<SurveyRequest, 'answeredAt' | 'score' | 'comment' | 'feedbackId'>,
  ): Promise<boolean>
  setFollowUp(id: string, ticketId: string): Promise<void>
  listRequests(workspaceId: string, limit: number): Promise<SurveyRequest[]>
  listForTicket(workspaceId: string, ticketId: string): Promise<SurveyRequest[]>
}

const clone = <T>(value: T): T => structuredClone(value)

export class MemoryServiceKnowledgeStore implements ServiceKnowledgeStore {
  private readonly categories = new Map<string, KbCategory>()
  private readonly articles = new Map<string, KbArticle>()
  private readonly centers = new Map<string, HelpCenter>()

  async listCategories(workspaceId: string) {
    return [...this.categories.values()]
      .filter((item) => item.workspaceId === workspaceId)
      .sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt))
      .map(clone)
  }
  async saveCategory(category: KbCategory) {
    this.categories.set(category.id, clone(category))
  }
  async deleteCategory(workspaceId: string, categoryId: string) {
    const found = this.categories.get(categoryId)
    if (!found || found.workspaceId !== workspaceId) return false
    this.categories.delete(categoryId)
    for (const article of this.articles.values())
      if (article.categoryId === categoryId) article.categoryId = null
    return true
  }
  async listArticles(workspaceId: string, status?: KbStatus) {
    return [...this.articles.values()]
      .filter((item) => item.workspaceId === workspaceId && (!status || item.status === status))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(clone)
  }
  async getArticle(workspaceId: string, articleId: string) {
    const found = this.articles.get(articleId)
    return found && found.workspaceId === workspaceId ? clone(found) : undefined
  }
  async getArticleBySlug(workspaceId: string, slug: string) {
    const found = [...this.articles.values()].find(
      (item) => item.workspaceId === workspaceId && item.slug === slug,
    )
    return found ? clone(found) : undefined
  }
  async createArticle(article: KbArticle) {
    if (await this.getArticleBySlug(article.workspaceId, article.slug)) return false
    this.articles.set(article.id, clone(article))
    return true
  }
  async updateArticle(
    workspaceId: string,
    articleId: string,
    expectedVersion: number,
    patch: KbArticlePatch,
    at: string,
  ): Promise<KbArticleUpdate> {
    const found = this.articles.get(articleId)
    if (!found || found.workspaceId !== workspaceId) return { kind: 'missing' }
    if (found.version !== expectedVersion) return { kind: 'conflict', article: clone(found) }
    if (patch.slug && patch.slug !== found.slug) {
      const other = await this.getArticleBySlug(workspaceId, patch.slug)
      if (other && other.id !== articleId) return { kind: 'slug_taken' }
    }
    const next = { ...found, ...clone(patch), updatedAt: at, version: found.version + 1 }
    this.articles.set(articleId, next)
    return { kind: 'ok', article: clone(next) }
  }
  async deleteArticle(workspaceId: string, articleId: string) {
    const found = this.articles.get(articleId)
    if (!found || found.workspaceId !== workspaceId) return false
    this.articles.delete(articleId)
    return true
  }
  async countView(workspaceId: string, articleId: string) {
    const found = this.articles.get(articleId)
    if (found && found.workspaceId === workspaceId) found.views += 1
  }
  async countVote(workspaceId: string, articleId: string, helpful: boolean) {
    const found = this.articles.get(articleId)
    if (!found || found.workspaceId !== workspaceId) return
    if (helpful) found.helpfulYes += 1
    else found.helpfulNo += 1
  }
  async getHelpCenter(workspaceId: string) {
    const found = this.centers.get(workspaceId)
    return found ? clone(found) : undefined
  }
  async findHelpCenter(publicKey: string) {
    const found = [...this.centers.values()].find((item) => item.publicKey === publicKey)
    return found ? clone(found) : undefined
  }
  async saveHelpCenter(center: HelpCenter) {
    this.centers.set(center.workspaceId, clone(center))
  }
}

export class MemoryServiceSurveyStore implements ServiceSurveyStore {
  private readonly settings = new Map<string, SurveySettings>()
  private readonly requests = new Map<string, SurveyRequest>()

  async getSettings(workspaceId: string) {
    const found = this.settings.get(workspaceId)
    return found ? clone(found) : undefined
  }
  async saveSettings(settings: SurveySettings) {
    this.settings.set(settings.workspaceId, clone(settings))
  }
  async createRequest(request: SurveyRequest) {
    this.requests.set(request.id, clone(request))
  }
  async findByToken(tokenHash: string) {
    const found = [...this.requests.values()].find((item) => item.tokenHash === tokenHash)
    return found ? clone(found) : undefined
  }
  async answer(
    id: string,
    patch: Pick<SurveyRequest, 'answeredAt' | 'score' | 'comment' | 'feedbackId'>,
  ) {
    const found = this.requests.get(id)
    if (!found || found.answeredAt) return false
    Object.assign(found, patch)
    return true
  }
  async setFollowUp(id: string, ticketId: string) {
    const found = this.requests.get(id)
    if (found) found.followUpTicketId = ticketId
  }
  async listRequests(workspaceId: string, limit: number) {
    return [...this.requests.values()]
      .filter((item) => item.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(clone)
  }
  async listForTicket(workspaceId: string, ticketId: string) {
    return (await this.listRequests(workspaceId, 10_000)).filter(
      (item) => item.ticketId === ticketId,
    )
  }
}

const iso = (value: string) => new Date(value).toISOString()
const isoOrNull = (value: string | null) => (value === null ? null : iso(value))

type ArticleRow = typeof serviceKbArticles.$inferSelect
type CategoryRow = typeof serviceKbCategories.$inferSelect
type RequestRow = typeof serviceSurveyRequests.$inferSelect

function toArticle(row: ArticleRow): KbArticle {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    categoryId: row.categoryId,
    title: row.title,
    slug: row.slug,
    summary: row.summary,
    body: row.body,
    keywords: [...row.keywords],
    status: row.status as KbStatus,
    views: row.views,
    helpfulYes: row.helpfulYes,
    helpfulNo: row.helpfulNo,
    authorId: row.authorId,
    publishedAt: isoOrNull(row.publishedAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    version: row.version,
  }
}

function toCategory(row: CategoryRow): KbCategory {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    description: row.description,
    position: row.position,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function toRequest(row: RequestRow): SurveyRequest {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    kind: row.kind as SurveyRequest['kind'],
    tokenHash: row.tokenHash,
    ticketId: row.ticketId,
    recipient: row.recipient,
    question: row.question,
    createdBy: row.createdBy,
    createdAt: iso(row.createdAt),
    expiresAt: iso(row.expiresAt),
    answeredAt: isoOrNull(row.answeredAt),
    score: row.score,
    comment: row.comment,
    feedbackId: row.feedbackId,
    followUpTicketId: row.followUpTicketId,
  }
}

function isUniqueViolation(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    if ((current as { code?: unknown }).code === '23505') return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

const a = serviceKbArticles
const k = serviceKbCategories

export class DrizzleServiceKnowledgeStore implements ServiceKnowledgeStore {
  constructor(private readonly db: AeraDatabase) {}

  async listCategories(workspaceId: string) {
    const rows = await this.db
      .select()
      .from(k)
      .where(eq(k.workspaceId, workspaceId))
      .orderBy(asc(k.position), asc(k.createdAt))
    return rows.map(toCategory)
  }
  async saveCategory(category: KbCategory) {
    await this.db
      .insert(k)
      .values(category)
      .onConflictDoUpdate({
        target: k.id,
        set: {
          name: category.name,
          description: category.description,
          position: category.position,
          updatedAt: category.updatedAt,
        },
        where: eq(k.workspaceId, category.workspaceId),
      })
  }
  async deleteCategory(workspaceId: string, categoryId: string) {
    const rows = await this.db
      .delete(k)
      .where(and(eq(k.workspaceId, workspaceId), eq(k.id, categoryId)))
      .returning({ id: k.id })
    return rows.length > 0
  }
  async listArticles(workspaceId: string, status?: KbStatus) {
    const rows = await this.db
      .select()
      .from(a)
      .where(and(eq(a.workspaceId, workspaceId), status ? eq(a.status, status) : undefined))
      .orderBy(desc(a.updatedAt))
      .limit(2000)
    return rows.map(toArticle)
  }
  async getArticle(workspaceId: string, articleId: string) {
    const [row] = await this.db
      .select()
      .from(a)
      .where(and(eq(a.workspaceId, workspaceId), eq(a.id, articleId)))
    return row ? toArticle(row) : undefined
  }
  async getArticleBySlug(workspaceId: string, slug: string) {
    const [row] = await this.db
      .select()
      .from(a)
      .where(and(eq(a.workspaceId, workspaceId), eq(a.slug, slug)))
    return row ? toArticle(row) : undefined
  }
  async createArticle(article: KbArticle) {
    try {
      await this.db.insert(a).values(article)
      return true
    } catch (error) {
      if (isUniqueViolation(error)) return false
      throw error
    }
  }
  async updateArticle(
    workspaceId: string,
    articleId: string,
    expectedVersion: number,
    patch: KbArticlePatch,
    at: string,
  ): Promise<KbArticleUpdate> {
    try {
      const [row] = await this.db
        .update(a)
        .set({ ...patch, updatedAt: at, version: sql`${a.version} + 1` })
        .where(
          and(eq(a.workspaceId, workspaceId), eq(a.id, articleId), eq(a.version, expectedVersion)),
        )
        .returning()
      if (row) return { kind: 'ok', article: toArticle(row) }
    } catch (error) {
      if (isUniqueViolation(error)) return { kind: 'slug_taken' }
      throw error
    }
    const current = await this.getArticle(workspaceId, articleId)
    return current ? { kind: 'conflict', article: current } : { kind: 'missing' }
  }
  async deleteArticle(workspaceId: string, articleId: string) {
    const rows = await this.db
      .delete(a)
      .where(and(eq(a.workspaceId, workspaceId), eq(a.id, articleId)))
      .returning({ id: a.id })
    return rows.length > 0
  }
  async countView(workspaceId: string, articleId: string) {
    await this.db
      .update(a)
      .set({ views: sql`${a.views} + 1` })
      .where(and(eq(a.workspaceId, workspaceId), eq(a.id, articleId)))
  }
  async countVote(workspaceId: string, articleId: string, helpful: boolean) {
    await this.db
      .update(a)
      .set(
        helpful ? { helpfulYes: sql`${a.helpfulYes} + 1` } : { helpfulNo: sql`${a.helpfulNo} + 1` },
      )
      .where(and(eq(a.workspaceId, workspaceId), eq(a.id, articleId)))
  }
  async getHelpCenter(workspaceId: string) {
    const [row] = await this.db
      .select()
      .from(serviceHelpCenters)
      .where(eq(serviceHelpCenters.workspaceId, workspaceId))
    return row ? { ...row, updatedAt: iso(row.updatedAt) } : undefined
  }
  async findHelpCenter(publicKey: string) {
    const [row] = await this.db
      .select()
      .from(serviceHelpCenters)
      .where(eq(serviceHelpCenters.publicKey, publicKey))
    return row ? { ...row, updatedAt: iso(row.updatedAt) } : undefined
  }
  async saveHelpCenter(center: HelpCenter) {
    await this.db
      .insert(serviceHelpCenters)
      .values(center)
      .onConflictDoUpdate({
        target: serviceHelpCenters.workspaceId,
        set: {
          publicKey: center.publicKey,
          enabled: center.enabled,
          title: center.title,
          updatedAt: center.updatedAt,
        },
      })
  }
}

const r = serviceSurveyRequests

export class DrizzleServiceSurveyStore implements ServiceSurveyStore {
  constructor(private readonly db: AeraDatabase) {}

  async getSettings(workspaceId: string) {
    const [row] = await this.db
      .select()
      .from(serviceSurveySettings)
      .where(eq(serviceSurveySettings.workspaceId, workspaceId))
    return row ? { ...row, updatedAt: iso(row.updatedAt) } : undefined
  }
  async saveSettings(settings: SurveySettings) {
    const { workspaceId: _id, ...set } = settings
    await this.db
      .insert(serviceSurveySettings)
      .values(settings)
      .onConflictDoUpdate({ target: serviceSurveySettings.workspaceId, set })
  }
  async createRequest(request: SurveyRequest) {
    await this.db.insert(r).values(request)
  }
  async findByToken(tokenHash: string) {
    const [row] = await this.db.select().from(r).where(eq(r.tokenHash, tokenHash))
    return row ? toRequest(row) : undefined
  }
  async answer(
    id: string,
    patch: Pick<SurveyRequest, 'answeredAt' | 'score' | 'comment' | 'feedbackId'>,
  ) {
    const rows = await this.db
      .update(r)
      .set(patch)
      .where(and(eq(r.id, id), sql`${r.answeredAt} is null`))
      .returning({ id: r.id })
    return rows.length > 0
  }
  async setFollowUp(id: string, ticketId: string) {
    await this.db.update(r).set({ followUpTicketId: ticketId }).where(eq(r.id, id))
  }
  async listRequests(workspaceId: string, limit: number) {
    const rows = await this.db
      .select()
      .from(r)
      .where(eq(r.workspaceId, workspaceId))
      .orderBy(desc(r.createdAt))
      .limit(limit)
    return rows.map(toRequest)
  }
  async listForTicket(workspaceId: string, ticketId: string) {
    const rows = await this.db
      .select()
      .from(r)
      .where(and(eq(r.workspaceId, workspaceId), eq(r.ticketId, ticketId)))
      .orderBy(desc(r.createdAt))
    return rows.map(toRequest)
  }
}
