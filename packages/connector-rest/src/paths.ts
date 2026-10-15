/**
 * Field paths are plain data addresses: `a.b`, `items[0].id`. No wildcards, filters,
 * expressions or code — the only operation is reading an own property or array index.
 */
export type PathSegment = string | number

/** ASCII or Unicode letters (field names of e.g. Cyrillic 1C configurations), digits, `_$-@`. */
const SEGMENT = /^[\p{L}_$@][\p{L}\p{N}_$@-]{0,63}$/u
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor'])
export const MAX_PATH_DEPTH = 8

export function parsePath(path: string): PathSegment[] | null {
  if (path.length === 0 || path.length > 256) return null
  const segments: PathSegment[] = []
  for (const part of path.split('.')) {
    const match = /^([^\[\]]+)((?:\[\d{1,4}\])*)$/.exec(part)
    if (!match || !SEGMENT.test(match[1]!) || FORBIDDEN.has(match[1]!)) return null
    segments.push(match[1]!)
    for (const index of match[2]!.matchAll(/\[(\d{1,4})\]/g)) segments.push(Number(index[1]))
  }
  return segments.length <= MAX_PATH_DEPTH ? segments : null
}

export function isValidPath(path: string): boolean {
  return parsePath(path) !== null
}

export function readPath(value: unknown, path: string): unknown {
  if (path === '') return value
  // OData annotations such as `@odata.nextLink` are literal top-level JSON keys whose dots are
  // part of the property name, not nesting. Restrict the exact-key shortcut to annotations so
  // ordinary dotted paths keep their existing nested-property semantics.
  if (
    path.startsWith('@') &&
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.hasOwn(value, path)
  )
    return (value as Record<string, unknown>)[path]
  const segments = parsePath(path)
  if (!segments) return undefined
  let current: unknown = value
  for (const segment of segments) {
    if (current === null || typeof current !== 'object') return undefined
    if (typeof segment === 'number') {
      if (!Array.isArray(current)) return undefined
      current = current[segment]
    } else {
      if (Array.isArray(current) || !Object.hasOwn(current, segment)) return undefined
      current = (current as Record<string, unknown>)[segment]
    }
  }
  return current
}

/** A scalar identifier or status as a string; objects and arrays are not identifiers. */
export function scalarString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : undefined
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return String(value)
  return undefined
}

export type DiscoveredField = {
  path: string
  type: 'string' | 'number' | 'boolean' | 'null' | 'object' | 'array'
  /** Truncated example for the mapping UI. */
  example: string | null
  /** Share of sampled records that carry a non-null value. */
  presence: number
}

function typeOf(value: unknown): DiscoveredField['type'] {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value === 'object' ? 'object' : (typeof value as DiscoveredField['type'])
}

/** Lists scalar leaf paths found in sample records (depth- and count-bounded). */
export function discoverFields(records: readonly unknown[], maxFields = 200): DiscoveredField[] {
  const found = new Map<
    string,
    { type: DiscoveredField['type']; example: unknown; count: number }
  >()
  const visit = (value: unknown, path: string, depth: number) => {
    if (found.size >= maxFields || depth > MAX_PATH_DEPTH) return
    const type = typeOf(value)
    if (type === 'object') {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (!SEGMENT.test(key) || FORBIDDEN.has(key)) continue
        visit(child, path ? `${path}.${key}` : key, depth + 1)
      }
      return
    }
    if (type === 'array') {
      const first = (value as unknown[])[0]
      if (first !== undefined && typeOf(first) === 'object') visit(first, `${path}[0]`, depth + 1)
      return
    }
    if (!path) return
    const entry = found.get(path)
    if (!entry) found.set(path, { type, example: value, count: value === null ? 0 : 1 })
    else {
      if (value !== null) entry.count += 1
      if (entry.type === 'null' && type !== 'null') {
        entry.type = type
        entry.example = value
      }
    }
  }
  for (const record of records) visit(record, '', 0)
  return [...found].map(([path, e]) => ({
    path,
    type: e.type,
    example: e.example === null || e.example === undefined ? null : String(e.example).slice(0, 80),
    presence: records.length === 0 ? 0 : e.count / records.length,
  }))
}
