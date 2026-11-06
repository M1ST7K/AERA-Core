import {
  createRestConnector,
  DEFAULT_EGRESS_POLICY,
  DraftError,
  RestHttpError,
  restCapabilities,
  validateMapping,
  validateRestDraft,
  type JsonResponse,
  type SafeRequest,
} from '@aera/connector-rest'
import { isConnectorError, type ConnectorContext, type SyncBatch } from '@aera/connector-sdk'
import { resolveStatus, type MappingProfile } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { compilePreset } from './compile'
import { presetById } from './index'
import { HISTORY_FROM, NOW } from './testing'

/**
 * Bitrix24 stage semantics and deals-only portals. Response shapes follow apidocs.bitrix24.ru:
 * crm.deal.list (STAGE_ID `C<N>:<STATUS>` outside the default funnel), crm.lead.list,
 * crm.settings.mode.get (1 classic, 2 simple CRM without leads) and the REST system errors
 * (`{ error, error_description }`, QUERY_LIMIT_EXCEEDED 503, OPERATION_TIME_LIMIT 429,
 * expired_token / INVALID_CREDENTIALS 401, "Access denied." for missing read rights).
 */
const compiled = compilePreset(presetById('bitrix24')!, {
  portal: 'acme.bitrix24.ru',
  webhook: '1/k3y9secret',
})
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

const deal = (id: string, stage: string) => ({
  ID: id,
  STAGE_ID: stage,
  OPPORTUNITY: '100.00',
  CURRENCY_ID: 'RUB',
  CATEGORY_ID: /^C(\d+):/.exec(stage)?.[1] ?? '0',
  DATE_CREATE: '2026-09-01T10:00:00+03:00',
  DATE_MODIFY: '2026-09-01T10:00:00+03:00',
})
const lead = (id: string, status: string) => ({
  ID: id,
  STATUS_ID: status,
  DATE_CREATE: '2026-09-01T09:00:00+03:00',
  DATE_MODIFY: '2026-09-01T09:00:00+03:00',
})
const contact = { ID: '7', NAME: 'Иван', DATE_CREATE: '2026-09-01T08:00:00+03:00' }

const DEALS = [
  deal('1', 'WON'),
  deal('2', 'LOSE'),
  deal('3', 'NEW'),
  deal('4', 'C1:WON'),
  deal('5', 'C12:LOSE'),
  deal('6', 'C3:NEW'),
  deal('7', 'C3:UC_K4Z1QX'),
  deal('8', 'PREPARATION'),
]
const LEADS = [
  lead('21', 'NEW'),
  lead('22', 'CONVERTED'),
  lead('23', 'JUNK'),
  lead('24', 'IN_PROCESS'),
]

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  ({ status, headers, body, bytes: 0, durationMs: 1 }) as JsonResponse
const list = (records: unknown[]) => json(200, { result: records, total: records.length, time: {} })

type Routes = Partial<
  Record<'mode' | 'deals' | 'leads' | 'contacts' | 'emails', () => JsonResponse>
>

function transportFor(routes: Routes, seen: string[] = []) {
  return async (request: SafeRequest): Promise<JsonResponse> => {
    const path = request.url.pathname
    seen.push(path)
    const route = path.endsWith('/crm.settings.mode.get.json')
      ? routes.mode
      : path.endsWith('/crm.deal.list.json')
        ? routes.deals
        : path.endsWith('/crm.lead.list.json')
          ? routes.leads
          : path.endsWith('/crm.contact.list.json')
            ? routes.contacts
            : path.endsWith('/crm.activity.list.json')
              ? (routes.emails ?? (() => list([])))
              : undefined
    if (!route) return json(404, { error: 'ERROR_METHOD_NOT_FOUND' })
    return route()
  }
}

function connectorFor(routes: Routes) {
  const seen: string[] = []
  const transport = transportFor(routes, seen)
  const connector = createRestConnector({
    config: compiled.config,
    capabilities: restCapabilities(compiled.config, compiled.fieldMaps),
    transport,
  })
  const ctx = {
    workspaceId: 'ws',
    connectionId: 'conn',
    credentials: compiled.secrets as Record<string, string>,
    config: compiled.config as unknown as Record<string, unknown>,
    mapping,
    historyFrom: HISTORY_FROM,
    now: () => NOW,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  } as unknown as ConnectorContext
  return { connector, ctx, seen }
}

async function syncAll(routes: Routes) {
  const { connector, ctx, seen } = connectorFor(routes)
  const batches: SyncBatch[] = []
  let cursor: string | null = null
  for (let i = 0; i < 20; i += 1) {
    const batch = await connector.runIncrementalSync(ctx, cursor)
    batches.push(batch)
    cursor = batch.nextCursor
    if (!batch.hasMore) break
  }
  const events = batches.flatMap((b) => b.events)
  const statusOf = (resource: string, id: string) => {
    const event = events.find((e) => e.providerEntityType === resource && e.providerEntityId === id)
    return event?.payload['status']
  }
  return { batches, events, seen, statusOf }
}

const failure = async (routes: Routes) => {
  try {
    await syncAll(routes)
  } catch (error) {
    return error
  }
  return null
}

const classic: Routes = {
  mode: () => json(200, { result: 1, time: {} }),
  deals: () => list(DEALS),
  leads: () => list(LEADS),
  contacts: () => list([contact]),
}

describe('Bitrix24 deal stages', () => {
  it('maps a funnel stage C<N>:<STATUS> by its status, the default funnel as is', async () => {
    const { statusOf } = await syncAll(classic)
    const state = (resource: string, id: string) =>
      resolveStatus(
        mapping,
        resource === 'deals' ? 'opportunity' : 'lead',
        String(statusOf(resource, id)),
      ).state
    expect(statusOf('deals', '1')).toBe('WON')
    expect(state('deals', '1')).toBe('completed')
    expect(state('deals', '2')).toBe('lost')
    expect(state('deals', '3')).toBe('created')
    // The native stage keeps its funnel prefix (funnel analytics needs it); the mapping reads it.
    expect(statusOf('deals', '4')).toBe('C1:WON')
    expect(state('deals', '4')).toBe('completed')
    expect(statusOf('deals', '5')).toBe('C12:LOSE')
    expect(state('deals', '5')).toBe('lost')
    expect(statusOf('deals', '6')).toBe('C3:NEW')
    expect(state('deals', '6')).toBe('created')
  })

  it('keeps an unknown custom stage unknown: never won or lost', async () => {
    const { statusOf } = await syncAll(classic)
    expect(statusOf('deals', '7')).toBe('C3:UC_K4Z1QX')
    expect(resolveStatus(mapping, 'opportunity', 'C3:UC_K4Z1QX').state).toBe('unknown')
    expect(statusOf('deals', '8')).toBe('PREPARATION')
    expect(resolveStatus(mapping, 'opportunity', 'PREPARATION').state).toBe('unknown')
  })

  it('reads the built-in failure stage APOLOGY as lost in every funnel', () => {
    expect(resolveStatus(mapping, 'opportunity', 'APOLOGY').state).toBe('lost')
    expect(resolveStatus(mapping, 'opportunity', 'C2:APOLOGY').state).toBe('lost')
  })

  it('reads lead statuses without assuming a funnel prefix', async () => {
    const { statusOf } = await syncAll({ ...classic, leads: () => list([lead('31', 'C1:WON')]) })
    expect(statusOf('leads', '31')).toBe('C1:WON')
    const all = await syncAll(classic)
    expect(all.statusOf('leads', '22')).toBe('CONVERTED')
    expect(resolveStatus(mapping, 'lead', 'CONVERTED').state).toBe('completed')
    expect(resolveStatus(mapping, 'lead', 'JUNK').state).toBe('lost')
    expect(resolveStatus(mapping, 'lead', 'IN_PROCESS').state).toBe('unknown')
  })

  it('only reads the documented prefix form as a known stage', () => {
    const preview = validateMapping(compiled.config, compiled.fieldMaps, compiled.statusMaps, {
      deals: [
        deal('1', 'C1:WON'),
        deal('2', 'C0:WON'),
        deal('3', 'X1:WON'),
        deal('4', 'C1:WON:EXTRA'),
        deal('5', 'C:WON'),
      ],
      leads: [],
      contacts: [],
    })
    // Statuses stay provider-native; only `C<N>:<STATUS>` resolves through the mapping.
    expect(preview.statuses.opportunity).toEqual([
      'C0:WON',
      'C1:WON',
      'C1:WON:EXTRA',
      'C:WON',
      'X1:WON',
    ])
    const states = preview.preview.map((row) => [row.externalId, row.state])
    expect(states).toEqual([
      ['1', 'completed'],
      ['2', 'unknown'],
      ['3', 'unknown'],
      ['4', 'unknown'],
      ['5', 'unknown'],
    ])
  })
})

describe('Bitrix24 deals-only portal', () => {
  it('skips leads in the simple CRM mode and keeps deals and contacts', async () => {
    const { batches, events, seen } = await syncAll({
      ...classic,
      mode: () => json(200, { result: 2, time: {} }),
      leads: () => {
        throw new Error('leads must not be requested in the simple CRM mode')
      },
    })
    expect(seen.some((p) => p.endsWith('/crm.lead.list.json'))).toBe(false)
    expect(events.filter((e) => e.providerEntityType === 'deals')).toHaveLength(DEALS.length)
    expect(events.filter((e) => e.providerEntityType === 'contacts')).toHaveLength(1)
    expect(events.some((e) => e.providerEntityType === 'leads')).toBe(false)
    expect(batches.flatMap((b) => b.unavailable ?? [])).toEqual([
      { providerEntityType: 'leads', canonicalType: 'lead' },
    ])
    expect(batches.flatMap((b) => b.warnings ?? [])).toContain('RESOURCE_UNAVAILABLE')
  })

  it('does not report leads unavailable in the classic mode', async () => {
    const { batches, events } = await syncAll(classic)
    expect(batches.flatMap((b) => b.unavailable ?? [])).toEqual([])
    expect(events.filter((e) => e.providerEntityType === 'leads')).toHaveLength(LEADS.length)
  })

  it('fails on an unexpected mode answer instead of guessing', async () => {
    for (const body of [{ result: 3 }, { result: null }, {}]) {
      const error = await failure({ ...classic, mode: () => json(200, body) })
      expect(isConnectorError(error) && error.code).toBe('PROVIDER_SCHEMA_CHANGED')
    }
  })
})

describe('Bitrix24 leads without read rights', () => {
  const denied = () => json(403, { error: '', error_description: 'Access denied.' })

  for (const [name, routes] of [
    ['crm.lead.list', { ...classic, leads: denied }],
    ['crm.settings.mode.get', { ...classic, mode: denied }],
  ] as const)
    it(`"Access denied." on ${name} skips leads as unknown and keeps deals`, async () => {
      const { batches, events } = await syncAll(routes)
      expect(events.filter((e) => e.providerEntityType === 'deals')).toHaveLength(DEALS.length)
      expect(events.filter((e) => e.providerEntityType === 'contacts')).toHaveLength(1)
      expect(events.some((e) => e.providerEntityType === 'leads')).toBe(false)
      expect(batches.flatMap((b) => b.unavailable ?? [])).toEqual([
        { providerEntityType: 'leads', canonicalType: 'lead', reason: 'access_denied' },
      ])
      const warnings = batches.flatMap((b) => b.warnings ?? [])
      expect(warnings).toContain('RESOURCE_ACCESS_DENIED')
      expect(warnings).not.toContain('RESOURCE_UNAVAILABLE')
    })
})

describe('Bitrix24 connect check (draft validation)', () => {
  const validate = (routes: Routes) =>
    validateRestDraft(
      {
        connection: {
          baseUrl: compiled.config.baseUrl,
          auth: compiled.config.auth,
          staticHeaders: compiled.config.staticHeaders,
          template: 'bitrix24',
        },
        resources: compiled.config.resources,
        secrets: compiled.secrets,
        fieldMaps: compiled.fieldMaps,
        statusMaps: compiled.statusMaps,
      },
      { policy: DEFAULT_EGRESS_POLICY, transport: transportFor(routes) },
    )
  const denied = () => json(403, { error: '', error_description: 'Access denied.' })

  it('connects a portal whose user cannot read leads', async () => {
    for (const routes of [
      { ...classic, leads: denied },
      { ...classic, mode: denied },
    ]) {
      const result = await validate(routes)
      expect(result.valid).toBe(true)
      expect(result.preview.some((row) => row.externalId === '4')).toBe(true)
    }
  })

  it('still refuses a portal whose user cannot read deals', async () => {
    await expect(validate({ ...classic, deals: denied })).rejects.toBeInstanceOf(DraftError)
  })
})

describe('Bitrix24 errors are never read as "leads switched off"', () => {
  const code = async (routes: Routes) => {
    const error = await failure(routes)
    return isConnectorError(error) ? error.code : error
  }

  it('permission: "Access denied." on deals or contacts still fails the sync', async () => {
    const denied = () => json(403, { error: '', error_description: 'Access denied.' })
    expect(await code({ ...classic, deals: denied })).toBe('AUTH_SCOPE_MISSING')
    expect(await code({ ...classic, contacts: denied })).toBe('AUTH_SCOPE_MISSING')
  })

  it('auth: an invalid webhook or an expired token fails, also on the mode check', async () => {
    const invalid = () =>
      json(401, { error: 'INVALID_CREDENTIALS', error_description: 'Invalid request credentials' })
    const expired = () =>
      json(401, {
        error: 'expired_token',
        error_description: 'The access token provided has expired',
      })
    expect(await code({ ...classic, mode: invalid })).toBe('AUTH_INVALID')
    expect(await code({ ...classic, leads: expired })).toBe('AUTH_INVALID')
    expect(await code({ ...classic, deals: invalid })).toBe('AUTH_INVALID')
  })

  it('rate limit: QUERY_LIMIT_EXCEEDED and OPERATION_TIME_LIMIT stay retryable failures', async () => {
    expect(
      await code({
        ...classic,
        leads: () =>
          json(503, { error: 'QUERY_LIMIT_EXCEEDED', error_description: 'Too many requests' }),
      }),
    ).toBe('PROVIDER_UNAVAILABLE')
    expect(
      await code({
        ...classic,
        mode: () =>
          json(429, { error: 'OPERATION_TIME_LIMIT', error_description: 'Method is blocked' }),
      }),
    ).toBe('RATE_LIMITED')
  })

  it('network and malformed responses fail', async () => {
    expect(
      await code({
        ...classic,
        leads: () => {
          throw new RestHttpError('NETWORK', 'socket hang up')
        },
      }),
    ).toBe('PROVIDER_UNAVAILABLE')
    expect(await code({ ...classic, leads: () => json(200, { error: 'x' }) })).toBe(
      'PROVIDER_SCHEMA_CHANGED',
    )
    expect(await code({ ...classic, mode: () => json(200, 'not json') })).toBe(
      'PROVIDER_SCHEMA_CHANGED',
    )
  })

  it('a method that is not found is not treated as switched off', async () => {
    expect(
      await code({
        ...classic,
        leads: () =>
          json(404, { error: 'ERROR_METHOD_NOT_FOUND', error_description: 'Method not found!' }),
      }),
    ).toBe('VALIDATION_FAILED')
  })
})

describe('Bitrix24 e-mail activities (R05 reply SLA)', () => {
  const email = (id: string, direction: '1' | '2', owner: [string, string], completed = 'N') => ({
    ID: id,
    OWNER_TYPE_ID: owner[0],
    OWNER_ID: owner[1],
    DIRECTION: direction,
    COMPLETED: completed,
    CREATED: '2026-09-02T10:00:00+03:00',
    LAST_UPDATED: '2026-09-02T10:00:00+03:00',
    // A portal that ignores `select` still must not leak content into the canonical payload.
    SUBJECT: 'Коммерческое предложение',
    DESCRIPTION: 'Текст письма клиента',
  })

  it('reads only e-mail metadata and links an e-mail to a deal only when the deal owns it', async () => {
    const { connector } = connectorFor(classic)
    const { events, seen } = await syncAll({
      ...classic,
      emails: () =>
        list([
          email('91', '1', ['2', '1']),
          email('92', '2', ['2', '1']),
          email('93', '1', ['3', '7'], 'Y'),
        ]),
    })
    expect(seen.some((path) => path.endsWith('/crm.activity.list.json'))).toBe(true)
    const byId = (id: string) =>
      events.find((e) => e.providerEntityType === 'emails' && e.providerEntityId === id)
    expect(byId('91')?.payload).toMatchObject({
      message_direction: 'incoming',
      message_closed: false,
      outcome_id: '1',
      outcome_type: 'deals',
    })
    expect(byId('92')?.payload['message_direction']).toBe('outgoing')
    // Owned by a contact, not a deal: no deal link is invented.
    expect(byId('93')?.payload['outcome_id']).toBeUndefined()
    expect(byId('93')?.payload['message_closed']).toBe(true)
    const text = JSON.stringify(events.filter((e) => e.providerEntityType === 'emails'))
    expect(text).not.toContain('Коммерческое')
    expect(text).not.toContain('Текст письма')

    const normalized = await connector.normalize({
      envelope: { providerEntityType: 'emails', providerEntityId: '91' } as never,
      payload: byId('91')!.payload,
    } as never)
    expect(normalized[0]).toMatchObject({
      canonicalType: 'communication',
      attributes: { channel: 'email', messageDirection: 'incoming' },
    })
  })
})
