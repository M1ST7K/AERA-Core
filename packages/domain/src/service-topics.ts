/**
 * Closed help-desk topic catalog. The model may only pick an id from this list;
 * an unmatched or invented topic is left untagged.
 */

export const SERVICE_TOPIC_ID = /^[a-z][a-z0-9_]{0,31}$/
export const SERVICE_TOPIC_LIMITS = { min: 1, max: 30, labelMax: 40 } as const

export type ServiceTopic = { id: string; label: string }

/** Built-in catalog until the workspace saves its own. Labels are Russian for the cabinet. */
export const DEFAULT_SERVICE_TOPICS: readonly ServiceTopic[] = [
  { id: 'plan', label: 'Тариф' },
  { id: 'billing', label: 'Оплата' },
  { id: 'sources', label: 'Источники' },
  { id: 'analytics', label: 'Аналитика' },
  { id: 'calls', label: 'Звонки' },
  { id: 'access', label: 'Доступ' },
  { id: 'automation', label: 'Автоматизации' },
  { id: 'export', label: 'Экспорт' },
  { id: 'bug', label: 'Ошибка' },
  { id: 'howto', label: 'Как пользоваться' },
]

export type TicketTagsOrigin = 'ai' | 'user'

export type ServiceTopicParseError = { field: string; code: string }

/**
 * Masks telephone numbers and email addresses before any text is sent to a model.
 * Replacement tokens are not reversible.
 */
export function maskContactPii(text: string): string {
  const emails = text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
  return emails
    .replace(/(?<![\dA-Z])(?:\+?\d[\d\s().-]{8,}\d)/gi, '[phone]')
    .replace(/(?<![\dA-Z])(?:8|\+7)[\d\s().-]{9,}\d/g, '[phone]')
}

export function parseServiceTopics(
  value: unknown,
): { topics: ServiceTopic[] } | ServiceTopicParseError {
  if (!Array.isArray(value)) return { field: 'topics', code: 'INVALID' }
  if (value.length < SERVICE_TOPIC_LIMITS.min || value.length > SERVICE_TOPIC_LIMITS.max)
    return { field: 'topics', code: 'COUNT' }
  const topics: ServiceTopic[] = []
  const seen = new Set<string>()
  for (const [index, raw] of value.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      return { field: `topics.${index}`, code: 'INVALID' }
    const row = raw as Record<string, unknown>
    const id = typeof row['id'] === 'string' ? row['id'].trim() : ''
    const label = typeof row['label'] === 'string' ? row['label'].replace(/\s+/g, ' ').trim() : ''
    if (!SERVICE_TOPIC_ID.test(id)) return { field: `topics.${index}.id`, code: 'INVALID' }
    if (!label || label.length > SERVICE_TOPIC_LIMITS.labelMax)
      return { field: `topics.${index}.label`, code: label ? 'TOO_LONG' : 'REQUIRED' }
    if (seen.has(id)) return { field: `topics.${index}.id`, code: 'DUPLICATE' }
    seen.add(id)
    topics.push({ id, label })
  }
  return { topics }
}

/** Accepts only a catalog id. Anything else, including a free-form name, is not a topic. */
export function topicFromCatalog(
  catalog: readonly ServiceTopic[],
  topicId: string | null | undefined,
): ServiceTopic | null {
  if (!topicId) return null
  return catalog.find((topic) => topic.id === topicId) ?? null
}

export function topicFromModelJson(
  catalog: readonly ServiceTopic[],
  raw: unknown,
): ServiceTopic | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = (raw as { topicId?: unknown }).topicId
  if (typeof id !== 'string') return null
  const trimmed = id.trim()
  if (trimmed === '' || trimmed === 'none' || trimmed === 'null') return null
  return topicFromCatalog(catalog, trimmed)
}

export function topicMatchingTags(
  catalog: readonly ServiceTopic[],
  tags: readonly string[],
): ServiceTopic | null {
  if (tags.length !== 1) return null
  const needle = tags[0]!.toLowerCase()
  return (
    catalog.find((topic) => topic.id === needle || topic.label.toLowerCase() === needle) ?? null
  )
}
