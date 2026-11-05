/**
 * Request templates: plain JSON documents and query values with `{{placeholder}}` markers.
 * There is no expression language — a placeholder is replaced by one value computed by the
 * connector (paging position, sync window) or, where the auth strategy allows it, by a secret
 * read from the vault at request time. Secrets never appear in stored configuration.
 */
export const SECRET_FIELDS = ['token', 'apiKey', 'username', 'password'] as const
export type SecretField = (typeof SECRET_FIELDS)[number]

export const PAGING_PLACEHOLDERS = ['offset', 'limit', 'page', 'cursor'] as const
export const WINDOW_PLACEHOLDERS = ['since', 'now'] as const
export type PlaceholderName =
  | (typeof PAGING_PLACEHOLDERS)[number]
  | (typeof WINDOW_PLACEHOLDERS)[number]
  | `secret:${SecretField}`
  | 'access_token'

export type JsonTemplate =
  string | number | boolean | null | JsonTemplate[] | { [key: string]: JsonTemplate }

const PLACEHOLDER = /\{\{([a-z_]+(?::[A-Za-z]+)?)\}\}/g
const WHOLE = /^\{\{([a-z_]+(?::[A-Za-z]+)?)\}\}$/
const KEY = /^[A-Za-z0-9_$.:@-]{1,64}$/
const MAX_DEPTH = 6
export const MAX_TEMPLATE_BYTES = 4_096

export function placeholdersIn(value: string): string[] {
  return [...value.matchAll(PLACEHOLDER)].map((m) => m[1]!)
}

export function isKnownPlaceholder(name: string): name is PlaceholderName {
  if ((PAGING_PLACEHOLDERS as readonly string[]).includes(name)) return true
  if ((WINDOW_PLACEHOLDERS as readonly string[]).includes(name)) return true
  if (name === 'access_token') return true
  return name.startsWith('secret:') && (SECRET_FIELDS as readonly string[]).includes(name.slice(7))
}

/** Every placeholder used anywhere in a template. */
export function templatePlaceholders(template: JsonTemplate): Set<string> {
  const found = new Set<string>()
  const visit = (node: JsonTemplate) => {
    if (typeof node === 'string') for (const p of placeholdersIn(node)) found.add(p)
    else if (Array.isArray(node)) node.forEach(visit)
    else if (node && typeof node === 'object') Object.values(node).forEach(visit)
  }
  visit(template)
  return found
}

/**
 * Validates an untrusted JSON template: bounded size and depth, plain keys, printable strings,
 * only known placeholders. Returns an error code or null.
 */
export function templateError(raw: unknown, allowed: (name: string) => boolean): string | null {
  let size: number
  try {
    size = Buffer.byteLength(JSON.stringify(raw) ?? '', 'utf8')
  } catch {
    return 'INVALID'
  }
  if (size > MAX_TEMPLATE_BYTES) return 'TOO_LARGE'
  let error: string | null = null
  const visit = (node: unknown, depth: number) => {
    if (error) return
    if (depth > MAX_DEPTH) error = 'TOO_DEEP'
    else if (node === null || typeof node === 'boolean') return
    else if (typeof node === 'number') {
      if (!Number.isFinite(node)) error = 'INVALID'
    } else if (typeof node === 'string') {
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f]/.test(node)) error = 'INVALID_VALUE'
      for (const p of placeholdersIn(node))
        if (!isKnownPlaceholder(p) || !allowed(p)) error = 'UNKNOWN_PLACEHOLDER'
      if (/\{\{|\}\}/.test(node.replace(PLACEHOLDER, ''))) error = 'UNKNOWN_PLACEHOLDER'
    } else if (Array.isArray(node)) {
      if (node.length > 50) error = 'TOO_LARGE'
      node.forEach((child) => visit(child, depth + 1))
    } else if (typeof node === 'object') {
      const entries = Object.entries(node as Record<string, unknown>)
      if (entries.length > 50) error = 'TOO_LARGE'
      for (const [key, child] of entries) {
        if (!KEY.test(key) || key === '__proto__' || key === 'constructor' || key === 'prototype')
          error = 'INVALID_KEY'
        visit(child, depth + 1)
      }
    } else error = 'INVALID'
  }
  visit(raw, 0)
  return error
}

export type TemplateValues = Partial<Record<string, string | number | undefined>>

/**
 * Renders a template. A string that is exactly one placeholder takes the value's type
 * (numbers stay numbers); an object key whose whole value resolves to `undefined` is omitted
 * (for example the cursor on the first page). Embedded placeholders are interpolated.
 */
export function renderTemplate(template: JsonTemplate, values: TemplateValues): unknown {
  if (typeof template === 'string') {
    const whole = WHOLE.exec(template)
    if (whole) return values[whole[1]!]
    return template.replace(PLACEHOLDER, (_m, name: string) => String(values[name] ?? ''))
  }
  if (Array.isArray(template))
    return template.map((t) => renderTemplate(t, values)).filter((v) => v !== undefined)
  if (template && typeof template === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(template)) {
      const value = renderTemplate(child, values)
      if (value !== undefined) out[key] = value
    }
    return out
  }
  return template
}

/** Interpolates placeholders into a single string (query values, header templates). */
export function renderString(template: string, values: TemplateValues): string {
  return template.replace(PLACEHOLDER, (_m, name: string) => String(values[name] ?? ''))
}

export const DATE_FORMATS = [
  'iso',
  'date',
  'unix',
  'unix_ms',
  'ymd_hms',
  'ymd_hms_ms',
  'dmy',
  'dmy_hms',
  /** `dd.mm.yyyy`, as Russian systems such as Renovatio expect. */
  'dmy_dot',
] as const
export type DateFormat = (typeof DATE_FORMATS)[number]

const OFFSET = /^([+-])(\d{2}):(\d{2})$/

export function isValidOffset(value: string): boolean {
  const m = OFFSET.exec(value)
  return !!m && Number(m[2]) <= 14 && Number(m[3]) < 60
}

export function offsetMinutes(offset: string | undefined): number {
  const m = offset ? OFFSET.exec(offset) : null
  if (!m) return 0
  const minutes = Number(m[2]) * 60 + Number(m[3])
  return m[1] === '-' ? -minutes : minutes
}

/** Formats an instant for a provider that expects local wall-clock time at a fixed offset. */
export function formatInstant(iso: string, format: DateFormat, offset?: string): string {
  const date = new Date(iso)
  if (format === 'iso') return date.toISOString()
  if (format === 'unix') return String(Math.floor(date.getTime() / 1000))
  if (format === 'unix_ms') return String(date.getTime())
  const local = new Date(date.getTime() + offsetMinutes(offset) * 60_000).toISOString()
  const [day, time] = local.split('T') as [string, string]
  const [y, mo, d] = day.split('-') as [string, string, string]
  const hms = time.slice(0, 8)
  switch (format) {
    case 'date':
      return day
    case 'ymd_hms':
      return `${day} ${hms}`
    case 'ymd_hms_ms':
      return `${day} ${time.slice(0, 12)}`
    case 'dmy':
      return `${d}/${mo}/${y}`
    case 'dmy_hms':
      return `${d}/${mo}/${y} ${hms}`
    case 'dmy_dot':
      return `${d}.${mo}.${y}`
  }
}
