import { describe, expect, it, vi } from 'vitest'
import {
  AIRTABLE_SELECTION_TTL_MS,
  AirtableMetadataHttpError,
  listAirtableBases,
  listAirtableTables,
  PendingAirtableSelections,
  airtableFieldMappingAuthorized,
  airtablePrimaryLabelField,
} from './airtable-discovery'
import type { SafeRequest } from '@aera/connector-rest'

const at = new Date('2026-11-07T16:40:00.000Z')
const BASE = 'app00000000000000'
const TABLE = 'tbl00000000000000'

function grant() {
  return {
    workspaceId: 'ws_owner',
    userId: 'owner',
    credentials: { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh' },
    grantedScopes: ['data.records:read', 'schema.bases:read'],
    bases: [{ id: BASE, name: 'Orders' }],
  }
}

describe('Airtable OAuth post-consent selection', () => {
  it('chooses only the provider-declared authorized primary text field as a display label', async () => {
    const primaryFieldId = 'fld11111111111111'
    const statusFieldId = 'fld22222222222222'
    const transport = async (_request: SafeRequest) => ({
      status: 200,
      headers: {},
      bytes: 10,
      durationMs: 1,
      body: {
        tables: [
          {
            id: TABLE,
            name: 'Клиенты',
            primaryFieldId,
            fields: [
              { id: primaryFieldId, name: 'Клиент', type: 'singleLineText' },
              { id: statusFieldId, name: 'Статус', type: 'singleSelect' },
            ],
          },
        ],
      },
    })
    const [table] = await listAirtableTables(
      {
        accessToken: 'synthetic',
        policy: {} as never,
        transport,
      },
      BASE,
    )
    expect(table?.primaryFieldId).toBe(primaryFieldId)
    expect(airtablePrimaryLabelField(table)).toBe(primaryFieldId)
    expect(airtablePrimaryLabelField({ ...table!, primaryFieldId: statusFieldId })).toBeUndefined()
    expect(
      airtablePrimaryLabelField({ ...table!, primaryFieldId: 'fld99999999999999' }),
    ).toBeUndefined()
    expect(airtablePrimaryLabelField({ ...table!, fields: [] })).toBeUndefined()
    expect(airtablePrimaryLabelField(undefined)).toBeUndefined()
  })

  it('maps only field IDs granted by the selected table and rejects cross-table or wrong types', () => {
    const schema = {
      id: TABLE,
      name: 'Встречи',
      fields: [
        { id: 'fld11111111111111', name: 'Сумма / потенциал', type: 'currency' },
        { id: 'fld22222222222222', name: 'Статус', type: 'singleSelect' },
        { id: 'fld33333333333333', name: 'Комментарий', type: 'multilineText' },
      ],
    }
    expect(
      airtableFieldMappingAuthorized(
        schema,
        'opportunity',
        'fld11111111111111',
        'fld22222222222222',
      ),
    ).toBe(true)
    expect(airtableFieldMappingAuthorized(schema, 'customer', 'fld11111111111111')).toBe(false)
    expect(
      airtableFieldMappingAuthorized(schema, 'product_or_service', undefined, 'fld22222222222222'),
    ).toBe(false)
    expect(airtableFieldMappingAuthorized(schema, 'booking', undefined, 'fld22222222222222')).toBe(
      true,
    )
    expect(
      airtableFieldMappingAuthorized(schema, 'opportunity', undefined, 'fld33333333333333'),
    ).toBe(false)
    expect(airtableFieldMappingAuthorized(schema, 'opportunity', 'fld99999999999999')).toBe(false)
    expect(airtableFieldMappingAuthorized(undefined, 'opportunity')).toBe(false)
  })
  it('binds the grant to the user and accepted base/table, and consumes only on success', () => {
    const pending = new PendingAirtableSelections()
    const { selectionId } = pending.create(grant(), at)
    expect(pending.peek(selectionId, 'other', at)).toBeNull()
    expect(
      pending.rememberTables(selectionId, 'other', BASE, [{ id: TABLE, name: 'Purchases' }], at),
    ).toBe(false)
    expect(
      pending.rememberTables(
        selectionId,
        'owner',
        'app99999999999999',
        [{ id: TABLE, name: 'Purchases' }],
        at,
      ),
    ).toBe(false)
    expect(
      pending.rememberTables(selectionId, 'owner', BASE, [{ id: TABLE, name: 'Purchases' }], at),
    ).toBe(true)
    expect(pending.reserve(selectionId, 'owner', BASE, 'tbl99999999999999', at)).toBeNull()
    expect(pending.reserve(selectionId, 'other', BASE, TABLE, at)).toBeNull()
    const firstReservation = pending.reserve(selectionId, 'owner', BASE, TABLE, at)
    expect(firstReservation?.workspaceId).toBe('ws_owner')
    const grantPacer = firstReservation?.paceProbe
    expect(typeof grantPacer).toBe('function')
    expect(pending.reserve(selectionId, 'owner', BASE, TABLE, at)).toBeNull()
    expect(pending.release(selectionId, 'owner')).toBe(true)
    const laterReservation = pending.reserve(selectionId, 'owner', BASE, TABLE, at)
    expect(laterReservation).not.toBeNull()
    expect(laterReservation?.paceProbe).toBe(grantPacer)
    expect(laterReservation?.sharedOauthGrantId).toBe(firstReservation?.sharedOauthGrantId)
    expect(pending.commit(selectionId, 'owner')).toBe(true)
    expect(pending.peek(selectionId, 'owner', at)).toBeNull()
  })

  it('retains the per-base delay across released reservations and separate chunks', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(at)
      const pending = new PendingAirtableSelections()
      const { selectionId } = pending.create(grant(), at)
      expect(pending.rememberTables(selectionId, 'owner', BASE,
        [{ id: TABLE, name: 'Orders' }], at)).toBe(true)
      const first = pending.reserveBatch(selectionId, 'owner',
        [{ baseId: BASE, tableId: TABLE }], at)
      expect(first).not.toBeNull()
      await first!.paceProbe(BASE)
      expect(pending.release(selectionId, 'owner')).toBe(true)

      const second = pending.reserveBatch(selectionId, 'owner',
        [{ baseId: BASE, tableId: TABLE }], at)
      expect(second).not.toBeNull()
      let permitted = false
      const wait = second!.paceProbe(BASE).then(() => { permitted = true })
      await vi.advanceTimersByTimeAsync(299)
      expect(permitted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await wait
      expect(permitted).toBe(true)
      expect(pending.commit(selectionId, 'owner')).toBe(true)
      expect(pending.peek(selectionId, 'owner', at)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })


  it('keeps long multi-chunk OAuth selections alive only when fresh tables are connected', () => {
    const pending = new PendingAirtableSelections()
    const { selectionId } = pending.create(grant(), at)
    expect(pending.rememberTables(
      selectionId, 'owner', BASE, [{ id: TABLE, name: 'Orders' }], at,
    )).toBe(true)
    const selected = [{ baseId: BASE, tableId: TABLE }]
    const nineMinutes = new Date(at.getTime() + 9 * 60_000)
    expect(pending.reserveBatch(selectionId, 'owner', selected, nineMinutes)).not.toBeNull()
    expect(pending.release(selectionId, 'other', nineMinutes)).toBe(false)
    expect(pending.release(selectionId, 'owner', nineMinutes)).toBe(true)

    // The original callback's 10-minute deadline has elapsed, but a connected
    // table renewed the idle window for later chunks under this same grant.
    const eighteenMinutes = new Date(at.getTime() + 18 * 60_000)
    expect(pending.reserveBatch(selectionId, 'owner', selected, eighteenMinutes)).not.toBeNull()
    expect(pending.release(selectionId, 'owner', eighteenMinutes)).toBe(true)
    expect(pending.peek(selectionId, 'owner',
      new Date(at.getTime() + 19 * 60_000))).not.toBeNull()

    // An all-duplicate/failed chunk must not extend an otherwise expired grant.
    expect(pending.reserveBatch(selectionId, 'owner', selected,
      new Date(at.getTime() + 27 * 60_000))).not.toBeNull()
    expect(pending.release(selectionId, 'owner')).toBe(true)
    expect(pending.peek(selectionId, 'owner',
      new Date(at.getTime() + 28 * 60_000))).toBeNull()
  })

  it('accepts 41 separate authorized tables across an active single OAuth grant', () => {
    const pending = new PendingAirtableSelections()
    const { selectionId } = pending.create(grant(), at)
    const tables = Array.from({ length: 41 }, (_, index) => ({
      id: 'tbl' + String(index).padStart(14, '0'),
      name: 'Synthetic table ' + index,
    }))
    expect(pending.rememberTables(selectionId, 'owner', BASE, tables, at)).toBe(true)
    const chosen = tables.map(({ id }) => ({ baseId: BASE, tableId: id }))
    expect(pending.reserveBatch(selectionId, 'owner', chosen.slice(0, 21), at)).toBeNull()

    let sharedGrant: string | undefined
    let total = 0
    for (let offset = 0; offset < chosen.length; offset += 5) {
      // Each batch arrives two minutes after the previous one. The entire
      // simulated operation takes 18 minutes: longer than the callback TTL.
      const progressedAt = new Date(at.getTime() + (Math.floor(offset / 5) + 1) * 120_000)
      const current = chosen.slice(offset, offset + 5)
      const selected = pending.reserveBatch(selectionId, 'owner', current, progressedAt)
      expect(selected).not.toBeNull()
      sharedGrant ??= selected!.sharedOauthGrantId
      expect(selected!.sharedOauthGrantId).toBe(sharedGrant)
      expect(pending.reserveBatch(selectionId, 'owner', current, progressedAt)).toBeNull()
      expect(pending.peek(selectionId, 'foreign', progressedAt)).toBeNull()
      total += current.length
      if (offset + current.length < chosen.length) {
        expect(pending.release(selectionId, 'owner', progressedAt)).toBe(true)
      } else {
        expect(pending.commit(selectionId, 'owner')).toBe(true)
      }
    }

    expect(total).toBe(41)
    expect(sharedGrant).toMatch(/^ag_/)
    expect(pending.peek(selectionId, 'owner', new Date(at.getTime() + 19 * 60_000))).toBeNull()
  })

  it('expires pending grants even when a user still owns a selection id', () => {
    const pending = new PendingAirtableSelections()
    const { selectionId } = pending.create(grant(), at)
    expect(
      pending.peek(selectionId, 'owner', new Date(at.getTime() + AIRTABLE_SELECTION_TTL_MS)),
    ).toBeNull()
  })

  it('reads allowlisted paginated metadata with the token only in headers', async () => {
    const requests: SafeRequest[] = []
    const transport = async (req: SafeRequest) => {
      requests.push(req)
      if (req.url.pathname === '/v0/meta/bases') {
        return {
          status: 200,
          headers: {},
          bytes: 0,
          durationMs: 1,
          body: req.url.searchParams.has('offset')
            ? { bases: [{ id: 'app11111111111111', name: 'Operations' }] }
            : { bases: [{ id: BASE, name: 'Sales' }], offset: 'next' },
        }
      }
      return {
        status: 200,
        headers: {},
        bytes: 0,
        durationMs: 1,
        body: { tables: [{ id: TABLE, name: 'Orders' }] },
      }
    }
    const common = { accessToken: 'SYNTHETIC_SECRET', policy: {} as never, transport }
    expect(await listAirtableBases(common)).toEqual([
      { id: BASE, name: 'Sales' },
      { id: 'app11111111111111', name: 'Operations' },
    ])
    expect(await listAirtableTables(common, BASE)).toEqual([{ id: TABLE, name: 'Orders' }])
    expect(requests).toHaveLength(3)
    for (const req of requests) {
      expect(req.url.hostname).toBe('api.airtable.com')
      expect(req.headers?.authorization).toBe('Bearer SYNTHETIC_SECRET')
      expect(req.url.href).not.toContain('SYNTHETIC_SECRET')
    }
    await expect(listAirtableTables(common, 'https://evil.example/')).rejects.toThrow(
      'AIRTABLE_BASE_INVALID',
    )
  })

  it('honors supported Airtable base schema dimensions without truncating tables or fields', async () => {
    const tables = Array.from({ length: 1_000 }, (_, i) => ({
      id: 'tbl' + String(i).padStart(14, '0'),
      name: 'Table ' + i,
    }))
    const fields = Array.from({ length: 500 }, (_, i) => ({
      id: 'fld' + String(i).padStart(14, '0'),
      name: 'Field ' + i,
      type: 'singleLineText',
    }))
    tables[0] = { ...tables[0]!, fields } as (typeof tables)[number]
    const transport = async (_request: SafeRequest) => ({
      status: 200, headers: {}, bytes: 0, durationMs: 1, body: { tables },
    })
    const large = await listAirtableTables({
      accessToken: 'synthetic', policy: {} as never, transport,
    }, BASE)
    expect(large).toHaveLength(1_000)
    expect(large[0]?.fields).toHaveLength(500)
    expect(large.at(-1)?.id).toBe('tbl00000000000999')

    const extraTable = async (_request: SafeRequest) => ({
      status: 200, headers: {}, bytes: 0, durationMs: 1,
      body: { tables: [...tables, { id: 'tbl00000000001000', name: 'Too many' }] },
    })
    await expect(listAirtableTables({
      accessToken: 'synthetic', policy: {} as never, transport: extraTable,
    }, BASE)).rejects.toThrow('AIRTABLE_METADATA_INVALID')

    const extraField = async (_request: SafeRequest) => ({
      status: 200, headers: {}, bytes: 0, durationMs: 1,
      body: { tables: [{ ...tables[0], fields: [...fields, {
        id: 'fld00000000000500', name: 'Out of bounds', type: 'singleLineText',
      }] }] },
    })
    await expect(listAirtableTables({
      accessToken: 'synthetic', policy: {} as never, transport: extraField,
    }, BASE)).rejects.toThrow('AIRTABLE_METADATA_INVALID')
  })

  it('reads 1500 accessible bases across pages without the obsolete 200-base limit', async () => {
    const ids = Array.from({ length: 1_500 }, (_, i) => ({
      id: 'app' + String(i).padStart(14, '0'), name: 'Base ' + i,
    }))
    const transport = async (request: SafeRequest) => {
      const offset = Number(request.url.searchParams.get('offset') ?? '0')
      return {
        status: 200, headers: {}, bytes: 0, durationMs: 1,
        body: {
          bases: ids.slice(offset, offset + 100),
          ...(offset + 100 < ids.length ? { offset: String(offset + 100) } : {}),
        },
      }
    }
    const bases = await listAirtableBases({
      accessToken: 'synthetic', policy: {} as never, transport,
    })
    expect(bases).toHaveLength(1_500)
    expect(bases[0]?.id).toBe('app00000000000000')
    expect(bases.at(-1)?.id).toBe('app00000000001499')
  })

  it('preserves only safe Airtable metadata HTTP status without exposing provider data', async () => {
    for (const status of [401, 403, 429, 503]) {
      const transport = async (_request: SafeRequest) => ({
        status, headers: {}, bytes: 0, durationMs: 1,
        body: { message: 'synthetic-provider-secret-must-not-appear' },
      })
      try {
        await listAirtableTables({
          accessToken: 'synthetic-token',
          policy: {} as never,
          transport,
        }, BASE)
        throw new Error('Expected metadata request to fail')
      } catch (error) {
        expect(error).toBeInstanceOf(AirtableMetadataHttpError)
        expect((error as AirtableMetadataHttpError).status).toBe(status)
        expect((error as Error).message).toBe('AIRTABLE_METADATA_UNAVAILABLE')
        expect(String(error)).not.toContain('synthetic-provider-secret')
        expect(String(error)).not.toContain('synthetic-token')
      }
    }
  })

  it('rejects an invalid metadata response rather than guessing a base/table', async () => {
    const transport = async (_req: SafeRequest) => ({
      status: 200,
      headers: {},
      bytes: 0,
      durationMs: 1,
      body: { bases: [{ id: 'wrong', name: 'Unexpected' }] },
    })
    await expect(
      listAirtableBases({ accessToken: 'a', policy: {} as never, transport }),
    ).rejects.toThrow('AIRTABLE_METADATA_INVALID')
  })
})
