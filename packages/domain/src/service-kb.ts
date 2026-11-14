/**
 * Knowledge base: categories, articles, the public help center and article search.
 * Search is a plain word match with light stemming, enough for a few hundred articles, and it
 * runs the same for the team, the help center and ticket suggestions.
 */

export const KB_LIMITS = {
  title: 200,
  summary: 300,
  body: 50_000,
  categoryName: 80,
  categoryDescription: 300,
  categories: 50,
  articles: 2000,
  keywords: 15,
  keyword: 40,
  helpCenterTitle: 80,
} as const

export type KbStatus = 'draft' | 'published' | 'archived'
export const KB_STATUSES: readonly KbStatus[] = ['draft', 'published', 'archived']

export type KbCategory = {
  id: string
  workspaceId: string
  name: string
  description: string
  position: number
  createdAt: string
  updatedAt: string
}

export type KbArticle = {
  id: string
  workspaceId: string
  categoryId: string | null
  title: string
  slug: string
  summary: string
  body: string
  keywords: string[]
  status: KbStatus
  views: number
  helpfulYes: number
  helpfulNo: number
  authorId: string | null
  publishedAt: string | null
  createdAt: string
  updatedAt: string
  version: number
}

export type HelpCenter = {
  workspaceId: string
  /** Random public key in the help center link; rotating it breaks old links on purpose. */
  publicKey: string
  enabled: boolean
  title: string
  updatedAt: string
}

const CYRILLIC: Record<string, string> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'h',
  ц: 'c',
  ч: 'ch',
  ш: 'sh',
  щ: 'sch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
}

/** A readable URL part from a title: Latin letters, digits and dashes, at most 80 characters. */
export function kbSlug(title: string): string {
  const latin = [...title.toLowerCase()].map((char) => CYRILLIC[char] ?? char).join('')
  const slug = latin
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '')
  return slug || 'article'
}

const STOP = new Set([
  'и',
  'в',
  'во',
  'на',
  'не',
  'что',
  'как',
  'с',
  'со',
  'по',
  'к',
  'ко',
  'у',
  'о',
  'об',
  'а',
  'но',
  'за',
  'из',
  'от',
  'до',
  'для',
  'это',
  'мы',
  'вы',
  'я',
  'он',
  'она',
  'они',
  'ли',
  'же',
  'бы',
  'мне',
  'нам',
  'вам',
  'меня',
  'или',
  'the',
  'a',
  'an',
  'to',
  'of',
  'in',
  'on',
  'for',
  'and',
  'or',
  'is',
  'are',
  'how',
  'what',
  'my',
  'i',
  'it',
  'be',
  'can',
  'do',
  'with',
])

/** Lower-case word stems: the first six letters, so «оплата», «оплаты», «оплатой» meet. */
export function kbTerms(text: string): string[] {
  const words =
    text
      .toLowerCase()
      .replace(/ё/g, 'е')
      .match(/[\p{L}\p{N}]+/gu) ?? []
  const terms = new Set<string>()
  for (const word of words) {
    if (word.length < 2 || STOP.has(word)) continue
    terms.add(word.length > 6 ? word.slice(0, 6) : word)
  }
  return [...terms]
}

/**
 * Relevance of an article for a query: title hits weigh most, then keywords, summary, body.
 * 0 means no query word matched.
 */
export function kbScore(
  article: Pick<KbArticle, 'title' | 'summary' | 'body' | 'keywords'>,
  query: string | readonly string[],
): number {
  const terms = typeof query === 'string' ? kbTerms(query) : query
  if (!terms.length) return 0
  const title = new Set(kbTerms(article.title))
  const keywords = new Set(kbTerms(article.keywords.join(' ')))
  const summary = new Set(kbTerms(article.summary))
  const body = new Set(kbTerms(article.body.slice(0, 20_000)))
  let score = 0
  let matched = 0
  for (const term of terms) {
    let hit = 0
    if (title.has(term)) hit += 6
    if (keywords.has(term)) hit += 4
    if (summary.has(term)) hit += 2
    if (body.has(term)) hit += 1
    if (hit) matched += 1
    score += hit
  }
  // Articles that cover more of the question rank above ones that repeat a single word.
  return matched ? score * (matched / terms.length) : 0
}

export function kbSearch<
  T extends Pick<KbArticle, 'title' | 'summary' | 'body' | 'keywords' | 'updatedAt'>,
>(articles: readonly T[], query: string, limit = 20): T[] {
  const terms = kbTerms(query)
  if (!terms.length) return []
  return articles
    .map((article) => ({ article, score: kbScore(article, terms) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || b.article.updatedAt.localeCompare(a.article.updatedAt))
    .slice(0, limit)
    .map((row) => row.article)
}

/** Share of «helpful» votes in whole percent; null without votes. */
export function kbHelpfulShare(
  article: Pick<KbArticle, 'helpfulYes' | 'helpfulNo'>,
): number | null {
  const total = article.helpfulYes + article.helpfulNo
  return total ? Math.round((article.helpfulYes / total) * 100) : null
}
