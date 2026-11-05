import {
  createRestConnector,
  readPath,
  restCapabilities,
  validateMapping,
  type JsonResponse,
  type JsonTemplate,
  type RestConfig,
  type RestResource,
  type SafeRequest,
} from '@aera/connector-rest'
import {
  createRawEnvelope,
  type ConnectorContext,
  type NormalizedEnvelope,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import type { CanonicalType, MappingProfile } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { compilePreset } from './compile'
import type { ApiPreset, Preset } from './types'

/**
 * Test harness (not exported from the package). Contract tests for every `api` preset. Responses are hand-written from the providers'
 * documentation examples and served by a fake transport that implements each preset's paging
 * protocol from its own configuration — no network. Each resource is read one record per page,
 * so every multi-record resource proves its pagination.
 */

export type Seen = {
  method: string
  url: URL
  headers: Record<string, string>
  body: Record<string, unknown> | undefined
}

export type Expected = {
  resource: string
  id: string
  type: CanonicalType
  /** `null` asserts the amount is unknown (not mapped / not provided), never 0. */
  amountMinor?: number | null
  currency?: string
  status?: string
  confirmed?: boolean
  direction?: 'incoming' | 'refund'
  occurredAt?: string
  customer?: string
  /** Ad spend rows: the platform campaign id. */
  campaign?: string
  /** The name the source gave the record, kept as is (ADR-022). */
  label?: string
}

export type Fixture = {
  values: Record<string, string>
  /** Records per resource key, in provider response shape. */
  records: Record<string, unknown[]>
  /** Extra response fields around the record array (meta, success flags). */
  envelope?: Record<string, unknown>
  expected: Expected[]
  /** Bodies of non-list requests (e.g. availability checks), keyed by path suffix. */
  responses?: Record<string, unknown>
  /** Proves where the secret travelled in the first data request. */
  auth: (request: Seen) => void
}

export const NOW = new Date('2026-10-01T12:00:00Z')
export const HISTORY_FROM = '2026-07-01T00:00:00.000Z'

function setPath(target: Record<string, unknown>, path: string, value: unknown) {
  const parts = path.split('.').flatMap((p) => {
    const m = /^([^[]+)((?:\[\d+\])*)$/.exec(p)!
    return [m[1]!, ...[...m[2]!.matchAll(/\[(\d+)\]/g)].map((x) => Number(x[1]))]
  })
  let node: Record<string | number, unknown> = target
  parts.forEach((part, i) => {
    if (i === parts.length - 1) node[part] = value
    else {
      node[part] ??= typeof parts[i + 1] === 'number' ? [] : {}
      node = node[part] as Record<string | number, unknown>
    }
  })
}

function placeholderValue(template: JsonTemplate | undefined, sent: unknown, name: string) {
  let found: unknown
  const visit = (node: unknown, value: unknown) => {
    if (node === `{{${name}}}`) found = value
    else if (node && typeof node === 'object')
      for (const [k, child] of Object.entries(node))
        visit(child, (value as Record<string, unknown> | undefined)?.[k])
  }
  visit(template, sent)
  return found
}

/** Every constant leaf of the template equals the sent body: tells POST resources apart. */
function bodyMatches(template: JsonTemplate, sent: unknown): boolean {
  if (typeof template === 'string') return /\{\{/.test(template) || template === sent
  if (template === null || typeof template !== 'object') return template === sent
  if (sent === null || typeof sent !== 'object') return false
  return Object.entries(template).every(([k, t]) =>
    bodyMatches(t, (sent as Record<string, unknown>)[k]),
  )
}

function emulator(config: RestConfig, fixture: Fixture) {
  const seen: Seen[] = []
  const base = new URL(config.baseUrl).pathname.replace(/\/$/, '')
  const transport = async (request: SafeRequest): Promise<JsonResponse> => {
    const body = request.body
      ? request.contentType === 'form'
        ? Object.fromEntries(new URLSearchParams(request.body))
        : (JSON.parse(request.body) as Record<string, unknown>)
      : undefined
    const req: Seen = {
      method: request.method ?? 'GET',
      url: request.url,
      headers: { ...request.headers },
      body,
    }
    seen.push(req)
    const ok = (payload: unknown): JsonResponse => ({
      status: 200,
      headers: {},
      body: payload,
      bytes: 0,
      durationMs: 1,
    })
    const auth = config.auth
    if (auth.kind === 'token_exchange' && request.url.pathname === `${base}${auth.path}`) {
      const response: Record<string, unknown> = {}
      setPath(response, auth.tokenPath, 'exchanged-token')
      return ok(response)
    }
    const path = decodeURIComponent(request.url.pathname)
    const fixed = Object.entries(fixture.responses ?? {}).find(([suffix]) => path.endsWith(suffix))
    if (fixed) return ok(fixed[1])
    const resource = config.resources.find(
      (r) =>
        path.endsWith(decodeURIComponent(r.path)) &&
        (r.method ?? 'GET') === req.method &&
        (!r.body || bodyMatches(r.body, req.body)),
    )
    if (!resource) return { status: 404, headers: {}, body: null, bytes: 0, durationMs: 1 }
    const payload = page(resource, req)
    return ok(
      resource.responseFormat === 'tsv' ? toTsv(payload as Record<string, unknown>[]) : payload,
    )
  }

  /** Report text as the provider writes it: a header row, then one tab-separated row each. */
  function toTsv(rows: Record<string, unknown>[]) {
    const header = Object.keys(rows[0] ?? {})
    return [header, ...rows.map((r) => header.map((h) => String(r[h] ?? '')))]
      .map((cells) => cells.join('\t'))
      .join('\n')
  }

  function page(resource: RestResource, req: Seen) {
    let records = fixture.records[resource.key] ?? []
    if (resource.window === 'daily') {
      // Per-day totals APIs: the fixture marks each record with the day it belongs to.
      const day = resource.updatedSinceParam
        ? req.url.searchParams.get(resource.updatedSinceParam)
        : (placeholderValue(resource.body, req.body, 'since') as string | undefined)
      records = records
        .filter((r) => (r as { __day?: string }).__day === day)
        .map((r) => {
          const { __day: _day, ...rest } = r as Record<string, unknown>
          return rest
        })
    }
    const p = resource.pagination
    const inBody = 'in' in p && p.in === 'body'
    const param = (name: string, placeholder: string) =>
      inBody
        ? placeholderValue(resource.body, req.body, placeholder)
        : req.url.searchParams.get(name)
    let index = 0
    if (p.kind === 'page') index = Number(param(p.pageParam, 'page')) - p.firstPage
    else if (p.kind === 'offset')
      index = Number(param(p.offsetParam, 'offset')) - (p.firstOffset ?? 0)
    else if (p.kind === 'cursor') {
      const cursor = param(p.cursorParam, 'cursor') as string | null | undefined
      if (p.nextCursorFromRecord)
        index = cursor
          ? records.findIndex((r) => String(readPath(r, p.nextCursorFromRecord!)) === cursor) + 1
          : 0
      else index = cursor && cursor !== p.firstCursor ? Number(cursor.slice(1)) : 0
    }
    const slice = p.kind === 'none' ? records : records.slice(index, index + 1)
    const more = p.kind !== 'none' && index + 1 < records.length
    if (!resource.responseRoot) return slice
    const response: Record<string, unknown> = structuredClone(fixture.envelope ?? {})
    setPath(response, resource.responseRoot, slice)
    if (p.kind === 'cursor' && p.nextCursorPath)
      setPath(response, p.nextCursorPath, more ? `c${index + 1}` : null)
    if (p.kind === 'cursor' && p.hasMorePath) setPath(response, p.hasMorePath, more)
    return response
  }
  return { seen, transport }
}

const logger = { debug() {}, info() {}, warn() {}, error() {} }

/** Compile → sync every page → normalize: the same path the runtime takes, minus storage. */
export async function runPreset(preset: ApiPreset, fixture: Fixture) {
  const compiled = compilePreset(preset, fixture.values)
  const config: RestConfig = {
    ...compiled.config,
    resources: compiled.config.resources.map((r) => ({ ...r, pageSize: 1 })),
  }
  // The live probe sees daily records already stamped with their `_day`.
  const samples = Object.fromEntries(
    Object.entries(fixture.records).map(([key, rows]) => [
      key,
      rows.map((r) => {
        const { __day: day, ...rest } = r as Record<string, unknown>
        return day === undefined ? r : { ...rest, _day: day }
      }),
    ]),
  )
  const validation = validateMapping(
    compiled.config,
    compiled.fieldMaps,
    compiled.statusMaps,
    samples,
  )
  const { seen, transport } = emulator(config, fixture)
  const mapping: MappingProfile = {
    id: 'm1',
    workspaceId: 'ws',
    connectionId: 'conn',
    version: 1,
    createdAt: NOW.toISOString(),
    createdBy: 'owner',
    statusMaps: compiled.statusMaps,
    fieldMaps: compiled.fieldMaps,
    requiredFields: [],
  }
  const connector = createRestConnector({
    config,
    capabilities: restCapabilities(config, compiled.fieldMaps),
    transport,
  })
  const ctx = {
    workspaceId: 'ws',
    connectionId: 'conn',
    credentials:
      compiled.config.auth.kind === 'oauth2'
        ? {
            accessToken: 'oauth-access-token',
            refreshToken: 'oauth-refresh-token',
            expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
          }
        : (compiled.secrets as Record<string, string>),
    config: config as unknown as Record<string, unknown>,
    mapping,
    historyFrom: HISTORY_FROM,
    now: () => NOW,
    logger,
  } as unknown as ConnectorContext
  const events: RawConnectorEvent[] = []
  let cursor: string | null = null
  for (let i = 0; i < 100; i += 1) {
    const batch = await connector.runIncrementalSync(ctx, cursor)
    events.push(...batch.events)
    cursor = batch.nextCursor
    if (!batch.hasMore) break
  }
  const normalized: NormalizedEnvelope[] = []
  for (const event of events)
    normalized.push(
      ...(await connector.normalize({
        envelope: createRawEnvelope({
          id: `raw-${normalized.length}`,
          workspaceId: 'ws',
          connectionId: 'conn',
          providerKey: connector.key,
          providerVersion: connector.version,
          connectorVersion: connector.version,
          mappingVersion: 1,
          event,
          receivedAt: NOW.toISOString(),
        }),
        payload: event.payload,
      })),
    )
  return { compiled, validation, seen, events, normalized }
}

function money(e: NormalizedEnvelope) {
  if (e.canonicalType === 'payment') return e.attributes.amount
  if (e.canonicalType === 'marketing_performance') return e.attributes.spend ?? null
  if (
    e.canonicalType === 'opportunity' ||
    e.canonicalType === 'booking' ||
    e.canonicalType === 'order'
  )
    return e.attributes.expectedValue ?? null
  return undefined
}

export function assertExpected(normalized: NormalizedEnvelope[], expected: Expected[]) {
  for (const want of expected) {
    const got = normalized.find(
      (e) => e.source.providerEntityType === want.resource && e.source.providerEntityId === want.id,
    )
    expect(got, `${want.resource}:${want.id}`).toBeDefined()
    if (!got) continue
    expect(got.canonicalType).toBe(want.type)
    const m = money(got)
    if (want.amountMinor === null) expect(m ?? null).toBeNull()
    else if (want.amountMinor !== undefined) {
      expect(m?.amountMinor).toBe(want.amountMinor)
      expect(Number.isInteger(m?.amountMinor)).toBe(true)
    }
    if (want.currency) expect(m?.currency).toBe(want.currency)
    if (want.status !== undefined) expect(got.nativeStatus).toBe(want.status)
    if (want.occurredAt) expect(got.occurredAt).toBe(want.occurredAt)
    if (want.customer) expect(got.relations.customer?.providerEntityId).toBe(want.customer)
    if (want.label !== undefined)
      expect((got.attributes as { displayLabel?: string }).displayLabel).toBe(want.label)
    if (want.campaign && got.canonicalType === 'marketing_performance')
      expect(got.attributes.campaignId).toBe(want.campaign)
    if (got.canonicalType === 'payment') {
      if (want.confirmed !== undefined) expect(got.attributes.confirmed).toBe(want.confirmed)
      if (want.direction) expect(got.attributes.direction).toBe(want.direction)
    }
  }
  // Nothing beyond the expectations was produced.
  expect(normalized.length).toBe(expected.length)
}

/** One test per `api` preset of a catalog list; fails if a preset has no fixture. */
/**
 * The same kind of value for a neighbouring account: a host's first letter or digit changes,
 * any other id's last one (ids keep their prefixes, such as `act_` or `app`).
 */
function otherAccount(value: string): string {
  const scheme = /^https?:\/\//.exec(value)?.[0].length ?? 0
  const chars = [...value].map((c, i) => (i >= scheme && /[a-z0-9]/i.test(c) ? i : -1))
  const positions = chars.filter((i) => i >= 0)
  const at = value.includes('.') ? positions[0]! : positions[positions.length - 1]!
  const c = value[at]!
  const next = /\d/.test(c)
    ? String((Number(c) + 1) % 10)
    : c.toLowerCase() === 'z'
      ? 'a'
      : String.fromCharCode(c.charCodeAt(0) + 1)
  return value.slice(0, at) + next + value.slice(at + 1)
}

export function describePresetFixtures(
  title: string,
  presets: readonly Preset[],
  fixtures: Record<string, Fixture>,
) {
  describe(title, () => {
    const apiPresets = presets.filter((p): p is ApiPreset => p.method === 'api')

    it('every api preset has a contract fixture', () => {
      expect(apiPresets.map((p) => p.id).filter((id) => !fixtures[id])).toEqual([])
    })

    // A reconnect trusts the compiled request to name the account, so each declared account
    // value has to change it: same request, same account.
    it.each(apiPresets.filter((p) => p.account?.length).map((p) => [p.id, p] as const))(
      '%s names its account in the request',
      (id, preset) => {
        const values = fixtures[id]!.values
        const request = (v: Record<string, string>) => {
          const { config } = compilePreset(preset, v)
          return JSON.stringify([config.baseUrl, config.staticHeaders, config.resources])
        }
        for (const key of preset.account!) {
          expect(preset.fields.find((f) => f.key === key && !f.optional && !f.secret)).toBeTruthy()
          const value = values[key]!
          expect(value).toBeTruthy()
          expect(request({ ...values, [key]: otherAccount(value) })).not.toBe(request(values))
        }
      },
    )

    it.each(apiPresets.map((p) => [p.id, p] as const))(
      '%s syncs canonical records',
      async (id, preset) => {
        const fixture = fixtures[id]!
        const { compiled, validation, seen, normalized } = await runPreset(preset, fixture)
        expect(validation.issues.filter((i) => i.severity === 'error')).toEqual([])
        // Secrets live in the vault only: never in the stored configuration.
        const stored = JSON.stringify(compiled.config)
        for (const value of Object.values(compiled.secrets)) expect(stored).not.toContain(value)
        expect(compiled.config.template).toBe(id)
        const auth = compiled.config.auth
        const firstData = seen.find(
          (r) => !(auth.kind === 'token_exchange' && r.url.pathname.endsWith(auth.path)),
        )!
        fixture.auth(firstData)
        assertExpected(normalized, fixture.expected)
        // Every record of the first resource was fetched on its own page.
        const first = compiled.config.resources[0]!
        if (first.pagination.kind !== 'none') {
          const pages = seen.filter((r) =>
            decodeURIComponent(r.url.pathname).endsWith(decodeURIComponent(first.path)),
          )
          expect(pages.length).toBeGreaterThanOrEqual(
            Math.min(2, fixture.records[first.key]!.length),
          )
        }
      },
    )
  })
}
