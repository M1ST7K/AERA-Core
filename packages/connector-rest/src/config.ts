import type { CanonicalType } from '@aera/domain'
import { isValidPath } from './paths'
import {
  DATE_FORMATS,
  isValidOffset,
  SECRET_FIELDS,
  templateError,
  templatePlaceholders,
  placeholdersIn,
  type DateFormat,
  type JsonTemplate,
  type SecretField,
} from './template'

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
  'external_task',
  'staff_member',
  'location',
  'marketing_performance',
  'communication',
] as const satisfies readonly CanonicalType[]
export type RestEntityType = (typeof REST_ENTITY_TYPES)[number]

/**
 * Secrets are never part of the config; they live in the vault under the field names of
 * `SECRET_FIELDS` and are placed into the request (header, query parameter, path segment or
 * JSON body) only at request time.
 */
export type RestAuth =
  | { kind: 'bearer' }
  | { kind: 'api_key_header'; headerName: string }
  | { kind: 'basic'; passwordOptional?: true }
  /** One header built from a non-secret template, e.g. `OAuth {{secret:token}}`. */
  | { kind: 'header_template'; headerName: string; template: string }
  /** `apiKey` sent as a query parameter (some APIs accept nothing else). */
  | { kind: 'query_param'; paramName: string }
  /** `token` is one to four path segments between the base URL and the resource path. */
  | { kind: 'path_secret' }
  /** Secrets referenced as `{{secret:…}}` in resource JSON bodies only (JSON-RPC style). */
  | { kind: 'body_template'; fields: SecretField[] }
  /**
   * Short-lived token obtained from a same-origin login endpoint with the stored secrets, kept in
   * memory only and sent through `template` (`{{access_token}}`).
   */
  | {
      kind: 'token_exchange'
      path: string
      body: JsonTemplate
      fields: SecretField[]
      tokenPath: string
      headerName: string
      template: string
      ttlSeconds: number
    }
  /**
   * OAuth 2.0 access token kept in the vault as `accessToken` / `refreshToken` / `expiresAt`
   * and refreshed through the server-configured client named `client` (its id, secret and
   * token endpoint never come from this configuration). The token goes into `Authorization:
   * Bearer` (or `Authorization: OAuth` with `scheme: 'OAuth'`, as Yandex Metrica expects), or
   * into the query parameter `paramName` when set.
   */
  | {
      kind: 'oauth2'
      client: string
      paramName?: string
      scheme?: 'Bearer' | 'OAuth'
      headerName?: string
    }

export type RestSecrets = Partial<Record<SecretField, string>>

/**
 * Paging values go to the query string by default. With `in: 'body'` they are only available
 * to the resource body template as `{{page}}`, `{{offset}}`, `{{limit}}` and `{{cursor}}`.
 */
export type RestPagination =
  | { kind: 'none' }
  | {
      kind: 'page'
      pageParam: string
      sizeParam?: string
      firstPage: 0 | 1
      in?: 'body'
    }
  | {
      kind: 'offset'
      offsetParam: string
      limitParam?: string
      /** Some APIs count records from 1. */
      firstOffset?: 0 | 1
      in?: 'body'
    }
  | {
      kind: 'cursor'
      cursorParam: string
      /** Where the next cursor is: in the response body, or a field of the last record. */
      nextCursorPath?: string
      nextCursorFromRecord?: string
      /** A boolean in the response that is false on the last page. */
      hasMorePath?: string
      firstCursor?: string
      sizeParam?: string
      in?: 'body'
    }
  | {
      /** Provider returns the exact URL/URI for the next page (Salesforce, OData/Dataverse). */
      kind: 'next_url'
      /** Response field containing the next URL; missing/empty means the last page. */
      nextUrlPath: string
    }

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
  /** Optional query parameter that filters by last change, rendered in `dateFormat`. */
  updatedSinceParam?: string
  /** GET by default. POST is for list/search endpoints that take a JSON body; never for writes. */
  method?: 'GET' | 'POST'
  body?: JsonTemplate
  /**
   * `form`: the POST body is sent as `application/x-www-form-urlencoded` instead of JSON. The
   * body template must then be flat (scalar values only).
   */
  bodyEncoding?: 'form'
  /**
   * Providers that answer failures with HTTP 200 and an error flag in the body: when the value at
   * `path` is one of `values`, the number at `statusPath` is treated as the HTTP status (401 →
   * credentials rejected, 403 → missing rights, 429 → rate limit, other → failed request).
   */
  errorEnvelope?: { path: string; values: string[]; statusPath: string }
  /** How `{{since}}`, `{{now}}` and `updatedSinceParam` are rendered (default ISO-8601 UTC). */
  dateFormat?: DateFormat
  /** Providers that cap the request window: the sync window never starts earlier than this. */
  maxLookbackDays?: number
  /** Only records whose value at `path` equals one of `values` are read. */
  recordFilter?: { path: string; values: string[] }
  /** How record timestamps are written: ISO-8601/Unix/RFC 2822 (default) or day-first. */
  timestampFormat?: 'iso' | 'dmy' | 'compact'
  /**
   * Further paths joined to `idPath` with ':' to form the external id, for report rows that are
   * unique only per combination (e.g. day and campaign).
   */
  idSuffixPaths?: string[]
  /**
   * `tsv`: the response is tab-separated text whose first line names the columns; each row becomes
   * a record keyed by column name. Bounded like JSON responses.
   */
  responseFormat?: 'json' | 'tsv'
  /**
   * Statuses (2xx) meaning "the report is still being prepared, ask again later": reported as a
   * rate limit with the delay from `header` (seconds), never as data.
   */
  retryOn?: { statuses: number[]; header?: string }
  /**
   * `daily`: the sync window is read one day at a time (`{{since}}` and `{{now}}` are both that
   * day) for APIs that return totals per requested period; each record gets `_day` (YYYY-MM-DD).
   */
  window?: 'daily'
  /**
   * Providers that decide the page size themselves (no size parameter): the number of records a
   * page may hold, instead of twice `pageSize`.
   */
  fixedPageSize?: number
  /**
   * `pipeline_prefix`: statuses of non-default pipelines are written `C<pipeline>:<STATUS>`
   * (pipeline a positive integer); they are mapped as `<STATUS>`. Any other value is kept as is.
   */
  statusFormat?: 'pipeline_prefix'
  /**
   * Accounts may have this resource switched off. Before reading it, `path` (GET, same auth) is
   * asked: a value at `valuePath` in `available` reads the resource, in `unavailable` skips it as
   * unavailable for the account; anything else, and any request failure, fails the sync.
   * `onDenied: 'skip'`: a refusal for missing read rights (HTTP 403) on the probe or the first
   * page skips the resource as unknown (`access_denied`) instead of failing the whole sync, so
   * the other resources are still read. Any other failure still fails the sync.
   */
  availability?: {
    path: string
    valuePath: string
    available: string[]
    unavailable: string[]
    onDenied?: 'skip'
  }
  /** Optional, visible per-resource 403: the user has not granted this data category. */
  onDenied?: 'skip'
}

export type RestConfig = {
  baseUrl: string
  auth: RestAuth
  staticHeaders: Record<string, string>
  resources: RestResource[]
  /** Offset for timestamps written without one (provider-local wall-clock time); default UTC. */
  timezone?: string
  /** Identifier of the catalog template the configuration was built from (metadata only). */
  template?: string
}

export const PAGE_SIZE = { min: 1, max: 200, default: 50 }
export const TIMEOUT_MS = { min: 1_000, max: 30_000, default: 15_000 }
export const MAX_RESOURCES = 10
const MAX_STATIC_HEADERS = 10
const MAX_QUERY_PARAMS = 10

const KEY = /^[a-z][a-z0-9_]{0,39}$/
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
/** Catalog template ids (`config.template`): also hyphenated, e.g. `yandex-direct`. */
const TEMPLATE_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/
const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/
const PARAM = /^[A-Za-z0-9_.[\]$<>:-]{1,64}$/
const PATH_SECRET = /^[A-Za-z0-9_-]{1,128}(?:\/[A-Za-z0-9_-]{1,128}){0,3}$/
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

const secretPlaceholder = (name: string) =>
  name.startsWith('secret:') && (SECRET_FIELDS as readonly string[]).includes(name.slice(7))

function secretFieldList(raw: unknown): SecretField[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > SECRET_FIELDS.length) return null
  if (!raw.every((f) => (SECRET_FIELDS as readonly unknown[]).includes(f))) return null
  return [...new Set(raw as SecretField[])]
}

/** Header templates carry exactly the placeholders of the declared strategy, nothing else. */
function headerTemplateError(template: string | undefined, allowed: (p: string) => boolean) {
  if (!template) return 'REQUIRED'
  if (!SAFE_VALUE.test(template) || template.length > 256) return 'INVALID_VALUE'
  const used = placeholdersIn(template)
  if (used.length === 0) return 'PLACEHOLDER_REQUIRED'
  if (used.some((p) => !allowed(p))) return 'UNKNOWN_PLACEHOLDER'
  if (/\{\{|\}\}/.test(template.replace(/\{\{[a-z_]+(?::[A-Za-z]+)?\}\}/g, '')))
    return 'UNKNOWN_PLACEHOLDER'
  return null
}

function authHeaderName(raw: unknown, errors: ConfigErrors, allowAuthorization: boolean) {
  const headerName = str(raw, 64)
  const lower = headerName?.toLowerCase()
  if (
    !headerName ||
    !HEADER_NAME.test(headerName) ||
    (isReservedHeader(headerName) && !(allowAuthorization && lower === 'authorization'))
  ) {
    errors['auth.headerName'] = headerName ? 'HEADER_NOT_ALLOWED' : 'REQUIRED'
    return undefined
  }
  return headerName
}

function parseAuth(raw: unknown, errors: ConfigErrors): RestAuth | undefined {
  if (!isRecord(raw)) {
    errors['auth.kind'] = 'REQUIRED'
    return undefined
  }
  switch (raw['kind']) {
    case 'bearer':
      return { kind: 'bearer' }
    case 'basic':
      return raw['passwordOptional'] === true
        ? { kind: 'basic', passwordOptional: true }
        : { kind: 'basic' }
    case 'api_key_header': {
      const headerName = authHeaderName(raw['headerName'], errors, false)
      return headerName ? { kind: 'api_key_header', headerName } : undefined
    }
    case 'header_template': {
      const headerName = authHeaderName(raw['headerName'], errors, true)
      const template = str(raw['template'], 256)
      const error = headerTemplateError(template, secretPlaceholder)
      if (error) errors['auth.template'] = error
      return headerName && !error
        ? { kind: 'header_template', headerName, template: template! }
        : undefined
    }
    case 'query_param': {
      const paramName = str(raw['paramName'], 64)
      if (!paramName || !PARAM.test(paramName)) {
        errors['auth.paramName'] = paramName ? 'INVALID' : 'REQUIRED'
        return undefined
      }
      return { kind: 'query_param', paramName }
    }
    case 'path_secret':
      return { kind: 'path_secret' }
    case 'oauth2': {
      const client = str(raw['client'], 40)
      if (!client || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(client)) {
        errors['auth.client'] = client ? 'INVALID' : 'REQUIRED'
        return undefined
      }
      const scheme = raw['scheme']
      if (scheme !== undefined && scheme !== 'Bearer' && scheme !== 'OAuth') {
        errors['auth.scheme'] = 'INVALID'
        return undefined
      }
      const headerName = raw['headerName'] === undefined ? undefined : str(raw['headerName'], 64)
      if (raw['headerName'] !== undefined) {
        // A signed-in provider may require an X-* API-token header instead of Authorization.
        // Other critical request headers remain forbidden, and no query param can be combined.
        if (
          !headerName ||
          !/^X-[A-Za-z0-9-]{1,62}$/i.test(headerName) ||
          raw['paramName'] !== undefined ||
          scheme !== undefined
        ) {
          errors['auth.headerName'] = 'HEADER_NOT_ALLOWED'
          return undefined
        }
      }
      if (raw['paramName'] === undefined)
        return {
          kind: 'oauth2',
          client,
          ...(scheme === 'OAuth' ? { scheme } : {}),
          ...(headerName ? { headerName } : {}),
        }
      const paramName = str(raw['paramName'], 64)
      if (!paramName || !PARAM.test(paramName)) {
        errors['auth.paramName'] = 'INVALID'
        return undefined
      }
      return { kind: 'oauth2', client, paramName }
    }
    case 'body_template': {
      const fields = secretFieldList(raw['fields'])
      if (!fields) {
        errors['auth.fields'] = 'INVALID'
        return undefined
      }
      return { kind: 'body_template', fields }
    }
    case 'token_exchange': {
      const before = Object.keys(errors).length
      const fields = secretFieldList(raw['fields'])
      if (!fields) errors['auth.fields'] = 'INVALID'
      const path = str(raw['path'], 256)
      if (
        !path ||
        !path.startsWith('/') ||
        path.startsWith('//') ||
        path.includes('..') ||
        /[?#\\\s]/.test(path) ||
        !SAFE_VALUE.test(path)
      )
        errors['auth.path'] = path ? 'INVALID_PATH' : 'REQUIRED'
      const allowedInBody = (p: string) =>
        secretPlaceholder(p) && !!fields?.includes(p.slice(7) as SecretField)
      const bodyError = templateError(raw['body'], allowedInBody)
      if (bodyError) errors['auth.body'] = bodyError
      else if (
        fields &&
        fields.some((f) => !templatePlaceholders(raw['body'] as JsonTemplate).has(`secret:${f}`))
      )
        errors['auth.body'] = 'SECRET_NOT_USED'
      const tokenPath = str(raw['tokenPath'], 256)
      if (!tokenPath || !isValidPath(tokenPath))
        errors['auth.tokenPath'] = tokenPath ? 'INVALID_PATH' : 'REQUIRED'
      const headerName = authHeaderName(raw['headerName'], errors, true)
      const template = str(raw['template'], 256)
      const templateErr = headerTemplateError(template, (p) => p === 'access_token')
      if (templateErr) errors['auth.template'] = templateErr
      const ttl = intIn(raw['ttlSeconds'], { min: 60, max: 86_400, default: 3_000 })
      if (ttl === null) errors['auth.ttlSeconds'] = 'OUT_OF_RANGE'
      if (Object.keys(errors).length > before) return undefined
      return {
        kind: 'token_exchange',
        path: path!,
        body: raw['body'] as JsonTemplate,
        fields: fields!,
        tokenPath: tokenPath!,
        headerName: headerName!,
        template: template!,
        ttlSeconds: ttl!,
      }
    }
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
    else if (auth && 'headerName' in auth && name.toLowerCase() === auth.headerName.toLowerCase())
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
  const inBody = raw['in'] === 'body'
  if (raw['in'] !== undefined && raw['in'] !== 'body' && raw['in'] !== 'query') return fail('in')
  const param = (name: string, optional = false) => {
    const value = str(raw[name], 64)
    if (value === undefined || value === '') return optional || inBody ? undefined : null
    return PARAM.test(value) ? value : null
  }
  const location = inBody ? { in: 'body' as const } : {}
  switch (raw['kind']) {
    case 'none':
      return { kind: 'none' }
    case 'page': {
      const pageParam = param('pageParam')
      const sizeParam = param('sizeParam', true)
      if (pageParam === null) return fail('pageParam', 'REQUIRED')
      if (sizeParam === null) return fail('sizeParam')
      const firstPage = raw['firstPage'] === 0 ? 0 : 1
      return {
        kind: 'page',
        pageParam: pageParam ?? 'page',
        firstPage,
        ...(sizeParam ? { sizeParam } : {}),
        ...location,
      }
    }
    case 'offset': {
      const offsetParam = param('offsetParam')
      const limitParam = param('limitParam', true)
      if (offsetParam === null) return fail('offsetParam', 'REQUIRED')
      if (limitParam === null) return fail('limitParam')
      return {
        kind: 'offset',
        offsetParam: offsetParam ?? 'offset',
        ...(limitParam ? { limitParam } : {}),
        ...(raw['firstOffset'] === 1 ? { firstOffset: 1 as const } : {}),
        ...location,
      }
    }
    case 'cursor': {
      const cursorParam = param('cursorParam')
      const sizeParam = param('sizeParam', true)
      const optionalPath = (name: string) => {
        const value = str(raw[name], 256)
        if (!value) return undefined
        return isValidPath(value) ? value : null
      }
      const nextCursorPath = optionalPath('nextCursorPath')
      const nextCursorFromRecord = optionalPath('nextCursorFromRecord')
      const hasMorePath = optionalPath('hasMorePath')
      if (cursorParam === null) return fail('cursorParam', 'REQUIRED')
      if (nextCursorPath === null) return fail('nextCursorPath', 'INVALID_PATH')
      if (nextCursorFromRecord === null) return fail('nextCursorFromRecord', 'INVALID_PATH')
      if (hasMorePath === null) return fail('hasMorePath', 'INVALID_PATH')
      if (!nextCursorPath === !nextCursorFromRecord) return fail('nextCursorPath', 'REQUIRED')
      if (sizeParam === null) return fail('sizeParam')
      const firstCursor = str(raw['firstCursor'], 128)
      if (firstCursor !== undefined && !SAFE_VALUE.test(firstCursor)) return fail('firstCursor')
      return {
        kind: 'cursor',
        cursorParam: cursorParam ?? 'cursor',
        ...(nextCursorPath ? { nextCursorPath } : {}),
        ...(nextCursorFromRecord ? { nextCursorFromRecord } : {}),
        ...(hasMorePath ? { hasMorePath } : {}),
        ...(firstCursor ? { firstCursor } : {}),
        ...(sizeParam ? { sizeParam } : {}),
        ...location,
      }
    }
    case 'next_url': {
      if (raw['in'] !== undefined) return fail('in')
      const nextUrlPath = str(raw['nextUrlPath'], 256)
      if (!nextUrlPath || !isValidPath(nextUrlPath))
        return fail('nextUrlPath', nextUrlPath ? 'INVALID_PATH' : 'REQUIRED')
      return { kind: 'next_url', nextUrlPath }
    }
    default:
      return fail('kind', 'UNSUPPORTED')
  }
}

export function parseResource(
  raw: unknown,
  prefix: string,
  errors: ConfigErrors,
  /** Secret fields a body template may reference (auth `body_template` only). */
  secretsInBody?: readonly SecretField[],
) {
  if (!isRecord(raw)) {
    errors[prefix] = 'INVALID'
    return undefined
  }
  const before = Object.keys(errors).length
  const key = str(raw['key'], 40)
  if (!key || !KEY.test(key) || UNSAFE_OBJECT_KEYS.has(key))
    errors[`${prefix}.key`] = key ? 'INVALID_KEY' : 'REQUIRED'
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
        if (
          !PARAM.test(name) ||
          typeof value !== 'string' ||
          !SAFE_VALUE.test(value) ||
          templateError(value, (p) => p === 'since' || p === 'now') !== null
        )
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
  const method = raw['method'] === undefined ? 'GET' : raw['method']
  if (method !== 'GET' && method !== 'POST') errors[`${prefix}.method`] = 'UNSUPPORTED'
  const body = raw['body']
  if (body !== undefined && body !== null) {
    if (method !== 'POST' || !isRecord(body)) errors[`${prefix}.body`] = 'INVALID'
    else {
      const allowed = (p: string) =>
        !p.startsWith('secret:') || (secretsInBody?.includes(p.slice(7) as SecretField) ?? false)
      const error = templateError(body, (p) => p !== 'access_token' && allowed(p))
      if (error) errors[`${prefix}.body`] = error
    }
  }
  if (pagination.kind !== 'none' && 'in' in pagination && method !== 'POST')
    errors[`${prefix}.pagination.in`] = 'INVALID'
  if (pagination.kind === 'next_url' && method !== 'GET')
    errors[`${prefix}.pagination.kind`] = 'GET_REQUIRED'
  const dateFormat = raw['dateFormat']
  if (dateFormat !== undefined && !DATE_FORMATS.includes(dateFormat as DateFormat))
    errors[`${prefix}.dateFormat`] = 'UNSUPPORTED'
  const lookback = raw['maxLookbackDays']
  if (
    lookback !== undefined &&
    !(
      typeof lookback === 'number' &&
      Number.isInteger(lookback) &&
      lookback >= 1 &&
      lookback <= 3_660
    )
  )
    errors[`${prefix}.maxLookbackDays`] = 'OUT_OF_RANGE'
  let recordFilter: RestResource['recordFilter']
  if (raw['recordFilter'] !== undefined) {
    const f = raw['recordFilter']
    const path = isRecord(f) ? str(f['path'], 256) : undefined
    const values = isRecord(f) ? f['values'] : undefined
    if (
      !path ||
      !isValidPath(path) ||
      !Array.isArray(values) ||
      values.length === 0 ||
      values.length > 20 ||
      !values.every((v) => typeof v === 'string' && v.length > 0 && v.length <= 64)
    )
      errors[`${prefix}.recordFilter`] = 'INVALID'
    else recordFilter = { path, values: values as string[] }
  }
  const timestampFormat = raw['timestampFormat']
  if (
    timestampFormat !== undefined &&
    timestampFormat !== 'iso' &&
    timestampFormat !== 'dmy' &&
    timestampFormat !== 'compact'
  )
    errors[`${prefix}.timestampFormat`] = 'UNSUPPORTED'
  const fixedPageSize = raw['fixedPageSize']
  if (
    fixedPageSize !== undefined &&
    !(
      Number.isInteger(fixedPageSize) &&
      (fixedPageSize as number) >= 1 &&
      (fixedPageSize as number) <= 10_000
    )
  )
    errors[`${prefix}.fixedPageSize`] = 'OUT_OF_RANGE'
  const suffixes = raw['idSuffixPaths']
  if (
    suffixes !== undefined &&
    !(
      Array.isArray(suffixes) &&
      suffixes.length > 0 &&
      suffixes.length <= 3 &&
      suffixes.every((p) => typeof p === 'string' && isValidPath(p))
    )
  )
    errors[`${prefix}.idSuffixPaths`] = 'INVALID_PATH'
  const responseFormat = raw['responseFormat']
  if (responseFormat !== undefined && responseFormat !== 'json' && responseFormat !== 'tsv')
    errors[`${prefix}.responseFormat`] = 'UNSUPPORTED'
  let retryOn: RestResource['retryOn']
  if (raw['retryOn'] !== undefined) {
    const r = raw['retryOn']
    const statuses = isRecord(r) ? r['statuses'] : undefined
    const header = isRecord(r) ? r['header'] : undefined
    if (
      !Array.isArray(statuses) ||
      statuses.length === 0 ||
      statuses.length > 3 ||
      !statuses.every((v) => Number.isInteger(v) && v >= 201 && v <= 299) ||
      (header !== undefined && !(typeof header === 'string' && HEADER_NAME.test(header)))
    )
      errors[`${prefix}.retryOn`] = 'INVALID'
    else
      retryOn = {
        statuses: statuses as number[],
        ...(typeof header === 'string' ? { header: header.toLowerCase() } : {}),
      }
  }
  const bodyEncoding = raw['bodyEncoding']
  if (bodyEncoding !== undefined) {
    const flat =
      isRecord(body) &&
      Object.values(body).every((v) => ['string', 'number', 'boolean'].includes(typeof v))
    if (bodyEncoding !== 'form') errors[`${prefix}.bodyEncoding`] = 'UNSUPPORTED'
    else if (method !== 'POST' || !flat) errors[`${prefix}.bodyEncoding`] = 'INVALID'
  }
  let errorEnvelope: RestResource['errorEnvelope']
  if (raw['errorEnvelope'] !== undefined) {
    const e = raw['errorEnvelope']
    const flagPath = isRecord(e) ? str(e['path'], 256) : undefined
    const statusPath = isRecord(e) ? str(e['statusPath'], 256) : undefined
    const flagValues = isRecord(e) ? e['values'] : undefined
    if (
      !flagPath ||
      !isValidPath(flagPath) ||
      !statusPath ||
      !isValidPath(statusPath) ||
      !Array.isArray(flagValues) ||
      flagValues.length === 0 ||
      flagValues.length > 5 ||
      !flagValues.every((v) => typeof v === 'string' && v.length > 0 && v.length <= 32)
    )
      errors[`${prefix}.errorEnvelope`] = 'INVALID'
    else errorEnvelope = { path: flagPath, values: flagValues as string[], statusPath }
  }
  const onDenied = raw['onDenied']
  if (onDenied !== undefined && onDenied !== 'skip') errors[`${prefix}.onDenied`] = 'UNSUPPORTED'
  const statusFormat = raw['statusFormat']
  if (statusFormat !== undefined && statusFormat !== 'pipeline_prefix')
    errors[`${prefix}.statusFormat`] = 'UNSUPPORTED'
  let availability: RestResource['availability']
  if (raw['availability'] !== undefined) {
    const a = raw['availability']
    const probePath = isRecord(a) ? str(a['path'], 256) : undefined
    const valuePath = isRecord(a) ? str(a['valuePath'], 256) : undefined
    const list = (v: unknown) =>
      Array.isArray(v) &&
      v.length > 0 &&
      v.length <= 10 &&
      v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 64)
        ? (v as string[])
        : null
    const available = isRecord(a) ? list(a['available']) : null
    const unavailable = isRecord(a) ? list(a['unavailable']) : null
    const onDenied = isRecord(a) ? a['onDenied'] : undefined
    if (
      !probePath ||
      !probePath.startsWith('/') ||
      probePath.startsWith('//') ||
      probePath.includes('..') ||
      /[?#\\\s]/.test(probePath) ||
      !SAFE_VALUE.test(probePath) ||
      !valuePath ||
      !isValidPath(valuePath) ||
      !available ||
      !unavailable ||
      available.some((v) => unavailable.includes(v)) ||
      (onDenied !== undefined && onDenied !== 'skip')
    )
      errors[`${prefix}.availability`] = 'INVALID'
    else
      availability = {
        path: probePath,
        valuePath,
        available,
        unavailable,
        ...(onDenied === 'skip' ? { onDenied: 'skip' as const } : {}),
      }
  }
  const window = raw['window']
  if (window !== undefined && window !== 'daily') errors[`${prefix}.window`] = 'UNSUPPORTED'
  if (window === 'daily' && !(typeof lookback === 'number' && lookback <= 400))
    errors[`${prefix}.maxLookbackDays`] = 'REQUIRED'
  if (Object.keys(errors).length > before) return undefined
  const resource: RestResource = {
    ...(onDenied === 'skip' ? { onDenied: 'skip' as const } : {}),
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
    ...(method === 'POST' ? { method: 'POST' as const } : {}),
    ...(isRecord(body) ? { body: body as JsonTemplate } : {}),
    ...(bodyEncoding === 'form' ? { bodyEncoding: 'form' as const } : {}),
    ...(errorEnvelope ? { errorEnvelope } : {}),
    ...(dateFormat ? { dateFormat: dateFormat as DateFormat } : {}),
    ...(typeof lookback === 'number' ? { maxLookbackDays: lookback } : {}),
    ...(recordFilter ? { recordFilter } : {}),
    ...(timestampFormat === 'dmy' || timestampFormat === 'compact'
      ? { timestampFormat: timestampFormat as 'dmy' | 'compact' }
      : {}),
    ...(typeof fixedPageSize === 'number' ? { fixedPageSize } : {}),
    ...(Array.isArray(suffixes) ? { idSuffixPaths: suffixes as string[] } : {}),
    ...(responseFormat === 'tsv' ? { responseFormat: 'tsv' as const } : {}),
    ...(retryOn ? { retryOn } : {}),
    ...(window === 'daily' ? { window: 'daily' as const } : {}),
    ...(statusFormat === 'pipeline_prefix' ? { statusFormat: 'pipeline_prefix' as const } : {}),
    ...(availability ? { availability } : {}),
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
      const resource = parseResource(
        r,
        `resources.${i}`,
        errors,
        auth?.kind === 'body_template' ? auth.fields : undefined,
      )
      if (!resource) return
      if (resources.some((existing) => existing.key === resource.key))
        errors[`resources.${i}.key`] = 'DUPLICATE_KEY'
      else resources.push(resource)
    })
  if (auth?.kind === 'body_template' && resources.length > 0) {
    const used = new Set(
      resources.flatMap((r) => (r.body ? [...templatePlaceholders(r.body)] : [])),
    )
    for (const field of auth.fields)
      if (!used.has(`secret:${field}`)) errors['auth.fields'] = 'SECRET_NOT_USED'
  }
  if (auth && resources.some((resource) => resource.pagination.kind === 'next_url')) {
    const changesProviderUrl =
      auth.kind === 'query_param' ||
      auth.kind === 'path_secret' ||
      (auth.kind === 'oauth2' && auth.paramName !== undefined)
    if (changesProviderUrl) errors['auth.kind'] = 'NEXT_URL_REQUIRES_HEADER_AUTH'
  }
  const timezone = raw['timezone']
  if (timezone !== undefined && !(typeof timezone === 'string' && isValidOffset(timezone)))
    errors['timezone'] = 'INVALID'
  const template = raw['template']
  if (template !== undefined && !(typeof template === 'string' && TEMPLATE_ID.test(template)))
    errors['template'] = 'INVALID'
  if (Object.keys(errors).length > 0) return { ok: false, errors }
  return {
    ok: true,
    value: {
      baseUrl: base.url!.toString().replace(/\/$/, ''),
      auth: auth!,
      staticHeaders,
      resources,
      ...(typeof timezone === 'string' && timezone !== '+00:00' ? { timezone } : {}),
      ...(typeof template === 'string' ? { template } : {}),
    },
  }
}

/** Vault field names a configuration needs, in display order. */
export function secretFieldsFor(auth: RestAuth): SecretField[] {
  switch (auth.kind) {
    case 'bearer':
    case 'path_secret':
      return ['token']
    case 'api_key_header':
    case 'query_param':
      return ['apiKey']
    case 'basic':
      return auth.passwordOptional ? ['username'] : ['username', 'password']
    case 'header_template':
      return SECRET_FIELDS.filter((f) => auth.template.includes(`{{secret:${f}}}`))
    case 'body_template':
    case 'token_exchange':
      return [...auth.fields]
    case 'oauth2':
      // Tokens are written by the OAuth consent flow, never entered by a person.
      return []
  }
}

export function parseRestSecrets(auth: RestAuth, raw: unknown): ParseResult<RestSecrets> {
  const value = isRecord(raw) ? raw : {}
  const secret = (name: string) => {
    const v = value[name]
    return typeof v === 'string' &&
      v.length > 0 &&
      v.length <= 4_096 &&
      SAFE_VALUE.test(v.slice(0, 512)) &&
      // eslint-disable-next-line no-control-regex
      !/[\u0000-\u001f\u007f]/.test(v)
      ? v
      : undefined
  }
  const errors: ConfigErrors = {}
  const secrets: RestSecrets = {}
  for (const field of secretFieldsFor(auth)) {
    const v = secret(field)
    if (!v) errors[`secrets.${field}`] = 'REQUIRED'
    else if (field === 'username' && auth.kind === 'basic' && v.includes(':'))
      errors['secrets.username'] = 'INVALID_VALUE'
    else if (auth.kind === 'path_secret' && !PATH_SECRET.test(v))
      errors[`secrets.${field}`] = 'INVALID_VALUE'
    else secrets[field] = v
  }
  if (auth.kind === 'basic' && auth.passwordOptional) {
    const password = secret('password')
    if (password) secrets.password = password
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: secrets }
}

/** Static authentication headers, built server-side just before the request. */
export function authHeaders(
  auth: RestAuth,
  secrets: Readonly<Record<string, string>>,
  accessToken?: string,
): Record<string, string> {
  const values = Object.fromEntries(
    SECRET_FIELDS.map((f) => [`secret:${f}`, secrets[f] ?? '']),
  ) as Record<string, string>
  const fill = (template: string, extra: Record<string, string> = {}) =>
    template.replace(
      /\{\{([a-z_]+(?::[A-Za-z]+)?)\}\}/g,
      (_m, name: string) => ({ ...values, ...extra })[name] ?? '',
    )
  switch (auth.kind) {
    case 'bearer':
      return { authorization: `Bearer ${secrets['token'] ?? ''}` }
    case 'api_key_header':
      return { [auth.headerName]: secrets['apiKey'] ?? '' }
    case 'basic':
      return {
        authorization: `Basic ${Buffer.from(`${secrets['username'] ?? ''}:${secrets['password'] ?? ''}`).toString('base64')}`,
      }
    case 'header_template':
      return { [auth.headerName]: fill(auth.template) }
    case 'token_exchange':
      return accessToken
        ? { [auth.headerName]: fill(auth.template, { access_token: accessToken }) }
        : {}
    case 'oauth2':
      return accessToken && !auth.paramName
        ? auth.headerName
          ? { [auth.headerName]: accessToken }
          : { authorization: `${auth.scheme ?? 'Bearer'} ${accessToken}` }
        : {}
    case 'query_param':
    case 'path_secret':
    case 'body_template':
      return {}
  }
}

/** Joins the base URL and a resource path; the result must stay on the base origin. */
export function resourceUrl(
  config: Pick<RestConfig, 'baseUrl'>,
  resource: Pick<RestResource, 'path' | 'query'>,
  options: { pathSecret?: string; window?: Record<string, string> } = {},
): URL {
  const base = new URL(config.baseUrl)
  const url = new URL(base.toString())
  if (options.pathSecret !== undefined && !PATH_SECRET.test(options.pathSecret))
    throw new Error('Path secret is not a plain path segment')
  const secretSegments = options.pathSecret ? `/${options.pathSecret}` : ''
  url.pathname = `${base.pathname.replace(/\/$/, '')}${secretSegments}${resource.path}`
  for (const [name, value] of Object.entries(resource.query))
    url.searchParams.set(
      name,
      value.replace(/\{\{(since|now)\}\}/g, (_m, p: string) => options.window?.[p] ?? ''),
    )
  if (url.origin !== base.origin) throw new Error('Resource URL left the configured origin')
  return url
}
