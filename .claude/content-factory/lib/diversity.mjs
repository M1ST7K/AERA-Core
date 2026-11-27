// Editorial diversity gate for the standalone static media (spec §0.1). A candidate is compared
// with the last 10 published/planned standalone materials of the same platform; any hard-rule
// violation blocks it. Thresholds are the spec's starting hypotheses, not industry benchmarks.

export const SERIES_CHARACTERS = ['артём', 'алина', 'олег', 'вася', 'кот сериала']
export const SALES_TOPICS = ['crm', 'звонки', 'лиды', 'конверсия', 'продажи']
export const VISUAL_FAMILIES = [
  'photo',
  'photo-meme',
  'collage',
  'infographic',
  'chart',
  'typographic-meme',
  'editorial-illustration',
  'vector-illustration',
  'parody',
  'video-cover',
  // owner directive 27.11: meme-media families
  'animal-photo',
  'pseudo-screen',
  'absurd-collage',
  'painting-reaction',
  'notice-parody',
  'poster-parody',
  'map-illustration',
  'reaction-photo',
  'minimal-card',
]
// Families that count as "minimalist infographic cards" (owner cap: ≤20% of the feed).
export const MINIMAL_FAMILIES = ['minimal-card', 'infographic', 'chart', 'typographic-meme']
const BANNED_PHRASES = [
  /а сколько у вас/i,
  /а вы считали/i,
  /напишите в комментариях/i,
  /причин, почему вам нужна/i,
]
const REQUIRED = [
  'content_id',
  'platform',
  'format_family',
  'visual_family',
  'topic_family',
  'meme_mechanism',
  'promotional',
  'contains_series_character',
]

export function emptyRegistry() {
  return { version: 1, items: [] }
}

export function lastN(registry, platform, n = 10, before) {
  return registry.items
    .filter((i) => i.platform === platform && i.standalone !== false && (!before || i.at < before))
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(-n)
}

export function diversityProblems(registry, candidate) {
  const problems = []
  for (const key of REQUIRED)
    if (candidate[key] === undefined) problems.push(`meta missing: ${key}`)
  if (problems.length) return problems
  if (!VISUAL_FAMILIES.includes(candidate.visual_family))
    problems.push(`unknown visual_family ${candidate.visual_family}`)
  if (candidate.contains_series_character)
    problems.push('series character in a standalone static post')
  const text = `${candidate.text ?? ''} ${candidate.image_text ?? ''}`.toLowerCase()
  for (const name of SERIES_CHARACTERS)
    if (new RegExp(`(^|[^а-яё])${name}`, 'i').test(text))
      problems.push(`series character name in text: ${name}`)
  for (const re of BANNED_PHRASES) if (re.test(text)) problems.push(`banned template: ${re.source}`)

  const recent = lastN(registry, candidate.platform, 10, candidate.at)
  const prev = recent.at(-1)
  if (prev) {
    if (prev.format_family === 'carousel' && candidate.format_family === 'carousel')
      problems.push('two carousels in a row')
    if (prev.visual_family === candidate.visual_family)
      problems.push(`same visual family as previous (${prev.visual_family})`)
    if (prev.topic_family === candidate.topic_family)
      problems.push(`same topic as previous (${prev.topic_family})`)
    if (prev.meme_mechanism && prev.meme_mechanism === candidate.meme_mechanism)
      problems.push(`same mechanism as previous (${prev.meme_mechanism})`)
  }
  // Owner directive 27.11: never more than 2 consecutive items from the same generator/template.
  if (candidate.style_source) {
    const last2 = recent.slice(-2)
    if (last2.length === 2 && last2.every((r) => r.style_source === candidate.style_source))
      problems.push(
        `third item in a row from the same generator/template (${candidate.style_source})`,
      )
  }
  const wide = [...lastN(registry, candidate.platform, 11, candidate.at), candidate]
  if (wide.length >= 10) {
    const minimal = wide.filter((w) => MINIMAL_FAMILIES.includes(w.visual_family)).length
    if (minimal / wide.length > 0.2)
      problems.push(`${minimal} of ${wide.length} recent posts are minimalist cards (max 20%)`)
    const carousels = wide.filter((w) => w.format_family === 'carousel').length
    if (carousels / wide.length > 0.2)
      problems.push(`${carousels} of ${wide.length} recent posts are carousels (max 20%)`)
  }
  if (wide.length >= 12 && new Set(wide.map((w) => w.visual_family)).size < 5)
    problems.push('fewer than 5 visual families in the last 12 posts')
  if (candidate.image_hash && recent.some((r) => r.image_hash === candidate.image_hash))
    problems.push('image already used in the last 10')

  const window = [...recent, candidate].slice(-10)
  if (window.length >= 10) {
    const families = new Set(window.map((w) => w.visual_family))
    if (families.size < 4)
      problems.push(`only ${families.size} visual families in the last 10 (need ≥4)`)
    const promo = window.filter((w) => w.promotional).length
    if (promo > 2) problems.push(`${promo} promotional posts in the last 10 (max 2)`)
    const nonSales = window.filter((w) => !SALES_TOPICS.includes(w.topic_family)).length
    if (nonSales < 5)
      problems.push(
        `only ${nonSales} posts outside CRM/calls/leads/conversion in the last 10 (need ≥5)`,
      )
    if (['x', 'threads'].includes(candidate.platform)) {
      const singles = window.filter((w) => w.format_family === 'single').length
      if (singles < 8)
        problems.push(
          `only ${singles} single visuals in the last 10 on ${candidate.platform} (need ≥8)`,
        )
    }
  }
  if (candidate.platform === 'instagram') {
    const ig = [...lastN(registry, 'instagram', 13, candidate.at), candidate]
    if (ig.length >= 14) {
      const carousels = ig.filter((w) => w.format_family === 'carousel').length
      if (carousels > 5)
        problems.push(`${carousels} carousels in the last 14 Instagram posts (max 5)`)
    }
  }
  return problems
}

export function register(registry, item) {
  if (registry.items.some((i) => i.content_id === item.content_id && i.platform === item.platform))
    return false
  registry.items.push(item)
  return true
}
