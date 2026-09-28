import type { CanonicalType } from '@aera/domain'
import { isValidPath } from './paths'

export const REST_CONNECTOR_KEY = 'rest-api'

/** Canonical types a user-described REST resource may be mapped to. */
export const REST_ENTITY_TYPES = [
  'customer',
  'lead',
  'opportunity',
  'booking',
  'order',
  'payment',
  'product_or_service',
  'staff_member',
  'location',
  'operational_signal',
] as const satisfies readonly CanonicalType[]
export type RestEntityType = (typeof REST_ENTITY_TYPES)[number]

/** Secrets are never part of the config; they live in the vault under these field names. */
export type RestAuth =
  | { kind: 'none' }
  | { kind: 'bearer' }
  | { kind: 'api_key_header'; headerName: string }
  | { kind: 'basic' }

export type RestSecrets = { token?: string; apiKey?: string; username?: string; password?: string }

export type RestPagination =
  | { kind: 'none' }
  | { kind: 'page'; pageParam: string; sizeParam?: string; firstPage: 0 | 1 }
  | { kind: 'offset'; offsetParam: string; limitParam: string }
  | { kind: 'cursor'; cursorParam: string; nextCursorPath: string; sizeParam?: string }

export type RestResource = {
  /** Stable provider entity type of the records, e.g. `orders`. Immutable after activation. */
  key: string
  entityType: RestEntityType
  /** Path relative to the base URL, e.g. `/v1/orders`. GET only. */
  path: string
  query: Record<string, string>
  /** Path to the record array in the response; empty when the body itself is the array. */
  responseRoot: string
  pagination: RestPagination
  pageSize: number
  timeoutMs: number
  idPath: string
  createdAtPath?: string
  updatedAtPath?: string
  /** Optional query parameter that filters by last change (ISO-8601 value). */
  updatedSinceParam?: string
}

export type RestConfig = {
  baseUrl: string
  auth: RestAuth
  staticHeaders: Record<string, string>
  resources: RestResource[]
}

export const PAGE_SIZE = { min: 1, max: 200, default: 50 }
export const TIMEOUT_MS = { min: 1_000, max: 30_000, default: 15_000 }
export const MAX_RESOURCES = 10
const MAX_STATIC_HEADERS = 10
const MAX_QUERY_PARAMS = 10

const KEY = /^[a-z][a-z0-9_]{0,39}$/
const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/
const PARAM = /^[A-Za-z0-9_.[\]-]{1,64}$/
const SAFE_VALUE = /^[\x20-\x7e]{0,512}$/

/**
 * Headers AERA always sets itself or that could smuggle identity, routing or cookies.
 * Authentication headers are constructed server-side from the vault, never from config.
 */
const SENSITIVE_STATIC_HEADER = /(^|-)(auth|api-?key|token|secret|credential|password|passwd)(-|$)/i

const RESERVED_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'expect',
  'accept-encoding',
  'forwarded',
  'x-real-ip',
  'origin',
  'referer',
])

export function isReservedHeader(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    RESERVED_HEADERS.has(lower) ||
    lower.startsWith('x-forwarded-') ||
    lower.startsWith('proxy-') ||
    lower.startsWith('sec-') ||
    lower.startsWith('x-aera-')
  )
}

export type ConfigErrors = Record<string, string>
export type ParseResult<T> = { ok: true; value: T } | { ok: false; errors: ConfigErrors }

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function str(v: unknown, max = 512): string | undefined {
  return typeof v === 'string' && v.length <= max ? v.trim() : undefined
}

function intIn(v: unknown, range: { min: number; max: number; default: number }): number | null {
  if (v === undefined || v === null) return range.default
  return typeof v === 'number' && Number.isInteger(v) && v >= range.min && v <= range.max ? v : null
}

export function parseBaseUrl(raw: unknown): { url?: URL; error?: string } {
  const value = str(raw, 2_048)
  if (!value) return { error: 'REQUIRED' }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return { error: 'INVALID_URL' }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { error: 'SCHEME_NOT_ALLOWED' }
  if (url.username || url.password) return { error: 'CREDENTIALS_IN_URL' }
  if (url.search || url.hash) return { error: 'QUERY_NOT_ALLOWED' }
  return { url }
}

function parseAuth(raw: unknown, errors: ConfigErrors): RestAuth | undefined {
  if (!isRecord(raw)) {
    errors['auth.kind'] = 'REQUIRED'
    return undefined
  }
  if (raw['kind'] === 'none') return { kind: 'none' }
  if (raw['kind'] === 'bearer') return { kind: 'bearer' }
  if (raw['kind'] === 'basic') return { kind: 'basic' }
  if (raw['kind'] === 'api_key_header') {
    const headerName = str(raw['headerName'], 64)
    if (!headerName || !HEADER_NAME.test(headerName) || isReservedHeader(headerName)) {
      errors['auth.headerName'] = headerName ? 'HEADER_NOT_ALLOWED' : 'REQUIRED'
      return undefined
    }
    return { kind: 'api_key_header', headerName }
  }
  errors['auth.kind'] = 'UNSUPPORTED'
  return undefined
}

function parseHeaders(raw: unknown, auth: RestAuth | undefined, errors: ConfigErrors) {
  const headers: Record<string, string> = {}
  if (raw === undefined || raw === null) return headers
  if (!isRecord(raw) || Object.keys(raw).length > MAX_STATIC_HEADERS) {
    errors['staticHeaders'] = 'INVALID'
    return headers
  }
  for (const [name, value] of Object.entries(raw)) {
    const field = `staticHeaders.${name}`
    if (!HEADER_NAME.test(name) || isReservedHeader(name) || SENSITIVE_STATIC_HEADER.test(name))
      errors[field] = 'HEADER_NOT_ALLOWED'
    else if (
      auth?.kind === 'api_key_header' &&
      name.toLowerCase() === auth.headerName.toLowerCase()
    )
      errors[field] = 'HEADER_NOT_ALLOWED'
    else if (typeof value !== 'string' || !SAFE_VALUE.test(value)) errors[field] = 'INVALID_VALUE'
    else headers[name] = value
  }
  return headers
}

function parsePagination(raw: unknown, prefix: string, errors: ConfigErrors): RestPagination {
  const fail = (field: string, code = 'INVALID'): RestPagination => {
    errors[`${prefix}.pagination.${field}`] = code
    return { kind: 'none' }
  }
  if (raw === undefined || raw === null) return { kind: 'none' }
  if (!isRecord(raw)) return fail('kind')
  const param = (name: string, optional = false) => {
    const value = str(raw[name], 64)
    if (value === undefined || value === '') return optional ? undefined : null
    return PARAM.test(value) ? value : null
  }
  switch (raw['kind']) {
    case 'none':
      return { kind: 'none' }
    case 'page': {
      const pageParam = param('pageParam')
      const sizeParam = param('sizeParam', true)
      if (!pageParam) return fail('pageParam', 'REQUIRED')
      if (sizeParam === null) return fail('sizeParam')
      const firstPage = raw['firstPage'] === 0 ? 0 : 1
      return { kind: 'page', pageParam, firstPage, ...(sizeParam ? { sizeParam } : {}) }
    }
    case 'offset': {
      const offsetParam = param('offsetParam')
      const limitParam = param('limitParam')
      if (!offsetParam) return fail('offsetParam', 'REQUIRED')
      if (!limitParam) return fail('limitParam', 'REQUIRED')
      return { kind: 'offset', offsetParam, limitParam }
    }
    case 'cursor': {
      const cursorParam = param('cursorParam')
      const sizeParam = param('sizeParam', true)
      const nextCursorPath = str(raw['nextCursorPath'], 256)
      if (!cursorParam) return fail('cursorParam', 'REQUIRED')
      if (!nextCursorPath || !isValidPath(nextCursorPath))
        return fail('nextCursorPath', nextCursorPath ? 'INVALID_PATH' : 'REQUIRED')
      if (sizeParam === null) return fail('sizeParam')
      return { kind: 'cursor', cursorParam, nextCursorPath, ...(sizeParam ? { sizeParam } : {}) }
    }
    default:
      return fail('kind', 'UNSUPPORTED')
  }
}

export function parseResource(raw: unknown, prefix: string, errors: ConfigErrors) {
  if (!isRecord(raw)) {
    errors[prefix] = 'INVALID'
    return undefined
  }
  const before = Object.keys(errors).length
  const key = str(raw['key'], 40)
  if (!key || !KEY.test(key)) errors[`${prefix}.key`] = key ? 'INVALID_KEY' : 'REQUIRED'
  const entityType = raw['entityType']
  if (!REST_ENTITY_TYPES.includes(entityType as RestEntityType))
    errors[`${prefix}.entityType`] = 'UNSUPPORTED_ENTITY_TYPE'
  const path = str(raw['path'], 512)
  if (!path) errors[`${prefix}.path`] = 'REQUIRED'
  else if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    path.includes('..') ||
    /[?#\\\s]/.test(path) ||
    !SAFE_VALUE.test(path)
  )
    errors[`${prefix}.path`] = 'INVALID_PATH'
  const query: Record<string, string> = {}
  const rawQuery = raw['query']
  if (rawQuery !== undefined && rawQuery !== null) {
    if (!isRecord(rawQuery) || Object.keys(rawQuery).length > MAX_QUERY_PARAMS)
      errors[`${prefix}.query`] = 'INVALID'
    else
      for (const [name, value] of Object.entries(rawQuery)) {
        if (!PARAM.test(name) || typeof value !== 'string' || !SAFE_VALUE.test(value))
          errors[`${prefix}.query.${name}`] = 'INVALID'
        else query[name] = value
      }
  }
  const responseRoot = str(raw['responseRoot'], 256) ?? ''
  if (responseRoot && !isValidPath(responseRoot)) errors[`${prefix}.responseRoot`] = 'INVALID_PATH'
  const pagination = parsePagination(raw['pagination'], prefix, errors)
  const pageSize = intIn(raw['pageSize'], PAGE_SIZE)
  if (pageSize === null) errors[`${prefix}.pageSize`] = 'OUT_OF_RANGE'
  const timeoutMs = intIn(raw['timeoutMs'], TIMEOUT_MS)
  if (timeoutMs === null) errors[`${prefix}.timeoutMs`] = 'OUT_OF_RANGE'
  const optionalPath = (name: string) => {
    const value = str(raw[name], 256)
    if (!value) return undefined
    if (!isValidPath(value)) errors[`${prefix}.${name}`] = 'INVALID_PATH'
    return value
  }
  const idPath = str(raw['idPath'], 256)
  if (!idPath) errors[`${prefix}.idPath`] = 'MISSING_EXTERNAL_ID'
  else if (!isValidPath(idPath)) errors[`${prefix}.idPath`] = 'INVALID_PATH'
  const createdAtPath = optionalPath('createdAtPath')
  const updatedAtPath = optionalPath('updatedAtPath')
  const since = str(raw['updatedSinceParam'], 64)
  if (since && !PARAM.test(since)) errors[`${prefix}.updatedSinceParam`] = 'INVALID'
  if (Object.keys(errors).length > before) return undefined
  const resource: RestResource = {
    key: key!,
    entityType: entityType as RestEntityType,
    path: path!,
    query,
    responseRoot,
    pagination,
    pageSize: pageSize!,
    timeoutMs: timeoutMs!,
    idPath: idPath!,
    ...(createdAtPath ? { createdAtPath } : {}),
    ...(updatedAtPath ? { updatedAtPath } : {}),
    ...(since ? { updatedSinceParam: since } : {}),
  }
  return resource
}

/** Validates an untrusted configuration; errors are keyed by field for the wizard. */
export function parseRestConfig(raw: unknown): ParseResult<RestConfig> {
  const errors: ConfigErrors = {}
  if (!isRecord(raw)) return { ok: false, errors: { config: 'INVALID' } }
  const base = parseBaseUrl(raw['baseUrl'])
  if (base.error) errors['baseUrl'] = base.error
  const auth = parseAuth(raw['auth'], errors)
  const staticHeaders = parseHeaders(raw['staticHeaders'], auth, errors)
  const resources: RestResource[] = []
  const rawResources = raw['resources']
  if (!Array.isArray(rawResources) || rawResources.length === 0) errors['resources'] = 'REQUIRED'
  else if (rawResources.length > MAX_RESOURCES) errors['resources'] = 'TOO_MANY'
  else
    rawResources.forEach((r, i) => {
      const resource = parseResource(r, `resources.${i}`, errors)
      if (!resource) return
      if (resources.some((existing) => existing.key === resource.key))
        errors[`resources.${i}.key`] = 'DUPLICATE_KEY'
      else resources.push(resource)
    })
  if (Object.keys(errors).length > 0) return { ok: false, errors }
  return {
    ok: true,
    value: {
      baseUrl: base.url!.toString().replace(/\/$/, ''),
      auth: auth!,
      staticHeaders,
      resources,
    },
  }
}

export function parseRestSecrets(auth: RestAuth, raw: unknown): ParseResult<RestSecrets> {
  const value = isRecord(raw) ? raw : {}
  const secret = (name: string) => {
    const v = value[name]
    return typeof v === 'string' &&
      v.length > 0 &&
      v.length <= 4_096 &&
      SAFE_VALUE.test(v.slice(0, 512))
      ? v
      : undefined
  }
  const errors: ConfigErrors = {}
  const secrets: RestSecrets = {}
  if (auth.kind === 'none') return { ok: true, value: secrets }
  if (auth.kind === 'bearer') {
    const token = secret('token')
    if (token) secrets.token = token
    else errors['secrets.token'] = 'REQUIRED'
  } else if (auth.kind === 'api_key_header') {
    const apiKey = secret('apiKey')
    if (apiKey) secrets.apiKey = apiKey
    else errors['secrets.apiKey'] = 'REQUIRED'
  } else {
    const username = secret('username')
    const password = secret('password')
    if (username && !username.includes(':')) secrets.username = username
    else errors['secrets.username'] = username ? 'INVALID_VALUE' : 'REQUIRED'
    if (password) secrets.password = password
    else errors['secrets.password'] = 'REQUIRED'
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: secrets }
}

/** Authentication headers, built server-side just before the request. */
export function authHeaders(auth: RestAuth, secrets: Readonly<Record<string, string>>) {
  switch (auth.kind) {
    case 'none':
      return {}
    case 'bearer':
      return { authorization: `Bearer ${secrets['token'] ?? ''}` }
    case 'api_key_header':
      return { [auth.headerName]: secrets['apiKey'] ?? '' }
    case 'basic':
      return {
        authorization: `Basic ${Buffer.from(`${secrets['username'] ?? ''}:${secrets['password'] ?? ''}`).toString('base64')}`,
      }
  }
}

/** Joins the base URL and a resource path; the result must stay on the base origin. */
export function resourceUrl(
  config: Pick<RestConfig, 'baseUrl'>,
  resource: Pick<RestResource, 'path' | 'query'>,
): URL {
  const base = new URL(config.baseUrl)
  const url = new URL(base.toString())
  url.pathname = `${base.pathname.replace(/\/$/, '')}${resource.path}`
  for (const [name, value] of Object.entries(resource.query)) url.searchParams.set(name, value)
  if (url.origin !== base.origin) throw new Error('Resource URL left the configured origin')
  return url
}
