import { describe, expect, it } from 'vitest'
import { FirstOfdFiscalReader, type FirstOfdTransport } from './first-ofd'

const FROM = new Date('2026-11-18T00:00:00.000Z')
const UNTIL = new Date('2026-11-19T00:00:00.000Z')
const input = {
  organisationKey: '1234567890.123456789',
  kkmRegId: '111112222233344',
  fromInsDate: FROM,
  toInsDate: UNTIL,
}

const document = (overrides: Record<string, unknown> = {}) => ({
  transactionType: 'Кассовый чек',
  transactionDate: '2026-11-18T14:12:35',
  insertedAt: '2026-11-18T12:12:35Z',
  kkmRegId: input.kkmRegId,
  fiscalDriveNumber: '1231231231231231',
  fiscalDocumentNumber: 42,
  fiscalSign: '123456789',
  fnsFlcStatus: 'OK',
  ticket: {
    operationType: 1,
    totalSum: 150.25,
    itemsCount: 2,
    buyerPhoneOrAddress: 'test@example.com',
    operator: { operatorName: 'Customer cashier personal name' },
    items: [
      { name: 'Кофе', quantity: 1, price: 100.25, sum: 100.25, ndsRate: 1,
        productCodeNew: { gs1: 'private marking' } },
      { name: 'Вода', quantity: 2, price: 25.00, sum: 50.00, ndsRate: 6 },
    ],
  },
  ...overrides,
})

function fixture({
  docs = [document()],
  capabilities = 'universal-api.transactions | universal-api.nomenclature',
  status = 200,
  timeGrant = '2026-01-01/2026-12-31',
  accessToAllKkms = false,
}: {
  docs?: unknown[]
  capabilities?: string
  status?: number
  timeGrant?: string
  accessToAllKkms?: boolean
} = {}) {
  const calls: Array<{ path: string; method?: string; authorization: string | null }> = []
  const transport: FirstOfdTransport = async (url, init) => {
    const path = new URL(url).pathname
    calls.push({
      path, method: init.method,
      authorization: new Headers(init.headers).get('authorization'),
    })
    expect(new URL(url).origin).toBe('https://universal-api.1-ofd.ru')
    if (path === '/api/auth') {
      expect(init.method).toBe('POST')
      expect(JSON.parse(String(init.body))).toEqual({ apiKey: 'read-only-key' })
      return Response.json({ token: 'Bearer eeeeeeeeeeeeeeeeeeeeeeeeeeee' })
    }
    expect(init.method).toBe('GET')
    expect(new Headers(init.headers).get('authorization'))
      .toBe('Bearer eeeeeeeeeeeeeeeeeeeeeeeeeeee')
    if (path.endsWith('/permissions')) {
      return Response.json({
        capabilities, accessToAllKkms,
        allKkmsPermissions: { globalInterval: timeGrant },
        kkmTimePermissions: { [input.kkmRegId]: timeGrant },
      })
    }
    if (path.endsWith('/documents')) {
      const qs = new URL(url).searchParams
      expect(qs.get('fromInsDate')).toBe(FROM.toISOString())
      expect(qs.get('toInsDate')).toBe(UNTIL.toISOString())
      expect(qs.get('transactionTypes')).toBe('TICKET')
      expect(qs.get('kkmRegId')).toBe(input.kkmRegId)
      return Response.json({ kkmRegId: input.kkmRegId, documents: docs }, { status })
    }
    throw new Error('Unknown request')
  }
  return { transport, calls }
}

describe('1-OFD fiscal evidence read boundary', () => {
  it('reads certified fiscal facts, exact RUB minor sums and product items, without PII', async () => {
    const { transport, calls } = fixture()
    const reader = new FirstOfdFiscalReader('read-only-key', transport)
    const batch = await reader.readDocuments(input)
    expect(calls.map((c) => c.path)).toEqual([
      '/api/auth',
      '/api/rent/v2/1234567890.123456789/permissions',
      '/api/rent/v2/organisations/1234567890.123456789/documents',
    ])
    expect(batch.coverage).toBe('unverified_no_pagination')
    expect(batch.receipts).toHaveLength(1)
    expect(batch.receipts[0]).toMatchObject({
      operation: 'sale',
      totalMinor: 15_025,
      kkmRegId: input.kkmRegId,
      cashRegisterLocalTime: '2026-11-18T14:12:35',
      ofdReceivedAtUtc: '2026-11-18T12:12:35.000Z',
      fiscalValidity: 'accepted',
      itemsCoverage: 'provided',
      linkedPaymentId: null,
      items: [
        { position: 0, name: 'Кофе', quantity: 1, priceMinor: 10_025,
          amountMinor: 10_025 },
        { position: 1, name: 'Вода', quantity: 2, priceMinor: 2_500,
          amountMinor: 5_000 },
      ],
    })
    const sanitized = JSON.stringify(batch)
    expect(sanitized).not.toContain('test@example.com')
    expect(sanitized).not.toContain('Customer cashier')
    expect(sanitized).not.toContain('private marking')
    expect(sanitized).not.toContain('buyerPhoneOrAddress')
  })

  it('never equates refund of arrival with a second sale', async () => {
    const f = fixture({ docs: [document({
      ticket: { operationType: 2, totalSum: 20,
        itemsCount: 1,
        items: [{ name: 'Возврат', quantity: 1, price: 20, sum: 20 }] },
    })] })
    const data = await new FirstOfdFiscalReader('read-only-key', f.transport)
      .readDocuments(input)
    expect(data.receipts[0]).toMatchObject({
      operation: 'sale_refund', totalMinor: 2000, linkedPaymentId: null,
    })
  })

  it('accepts the official OFD document sample UTC date without milliseconds', async () => {
    // The published API sample contains insertedAt: "1970-01-01T00:00:00Z".
    const f = fixture({ docs: [document({ insertedAt: '2026-11-18T12:12:35Z' })] })
    const batch = await new FirstOfdFiscalReader('read-only-key', f.transport)
      .readDocuments(input)
    expect(batch.receipts[0]?.ofdReceivedAtUtc).toBe('2026-11-18T12:12:35.000Z')
  })

  it('rejects calendar rollover instead of silently changing the receipt date', async () => {
    const f = fixture({ docs: [document({ insertedAt: '2026-02-30T12:12:35Z' })] })
    await expect(new FirstOfdFiscalReader('read-only-key', f.transport)
      .readDocuments(input)).rejects.toMatchObject({ code: 'SCHEMA_CHANGED' })
  })

  it('rejects impossible local fiscal dates without pretending they are UTC', async () => {
    const f = fixture({ docs: [document({ transactionDate: '2026-02-30T14:12:35' })] })
    await expect(new FirstOfdFiscalReader('read-only-key', f.transport)
      .readDocuments(input)).rejects.toMatchObject({ code: 'SCHEMA_CHANGED' })
  })

  it('rejects invalid or reversed cash-register permission windows', async () => {
    for (const timeGrant of [
      '2026-02-30T00:00:00/2026-12-31T00:00:00',
      '2026-12-31T00:00:00/2026-01-01T00:00:00',
      '2026-11-01T24:00:00/2026-12-31T00:00:00',
    ]) {
      const f = fixture({ timeGrant })
      await expect(new FirstOfdFiscalReader('read-only-key', f.transport)
        .readDocuments(input)).rejects.toMatchObject({ code: 'ACCESS_DENIED' })
      expect(f.calls.some((call) => call.path.endsWith('/documents'))).toBe(false)
    }
  })

  it('does not infer cash timestamps from the UTC OFD arrival instant', async () => {
    const f = fixture()
    const data = await new FirstOfdFiscalReader('read-only-key', f.transport)
      .readDocuments(input)
    expect(data.receipts[0]!.cashRegisterLocalTime).not.toBe(
      data.receipts[0]!.ofdReceivedAtUtc,
    )
    expect(data.receipts[0]!.cashRegisterLocalTime.endsWith('Z')).toBe(false)
  })

  it('refuses a merchant grant missing the independent nomenclature permission', async () => {
    const f = fixture({ capabilities: 'universal-api.transactions' })
    await expect(new FirstOfdFiscalReader('read-only-key', f.transport)
      .readDocuments(input)).rejects.toMatchObject({
        code: 'NOMENCLATURE_NOT_GRANTED',
      })
    expect(f.calls.every((call) => !call.path.endsWith('/documents'))).toBe(true)
  })

  it('does not turn an omitted basket into zero products', async () => {
    const f = fixture({ docs: [document({
      ticket: { operationType: 1, totalSum: 99, itemsCount: 3 },
    })] })
    await expect(new FirstOfdFiscalReader('read-only-key', f.transport)
      .readDocuments(input)).rejects.toMatchObject({
        code: 'NOMENCLATURE_NOT_GRANTED',
      })
  })

  it('never silently loses two separate receipts with the same amount', async () => {
    const f = fixture({ docs: [
      document(),
      document({ fiscalDocumentNumber: 43, fiscalSign: '987654321' }),
    ] })
    const result = await new FirstOfdFiscalReader('read-only-key', f.transport)
      .readDocuments(input)
    expect(result.receipts).toHaveLength(2)
    expect(result.receipts[0]!.totalMinor).toBe(result.receipts[1]!.totalMinor)
    expect(result.receipts[0]!.providerId).not.toBe(result.receipts[1]!.providerId)
  })

  it('fails closed on duplicate fiscal identity, missing time or non-accepted fiscal status', async () => {
    const duplicate = fixture({ docs: [document(), document()] })
    await expect(new FirstOfdFiscalReader('read-only-key', duplicate.transport)
      .readDocuments(input)).rejects.toMatchObject({ code: 'SCHEMA_CHANGED' })
    const badTime = fixture({ docs: [document({ transactionDate: '2026-11-18T14:12:35Z' })] })
    await expect(new FirstOfdFiscalReader('read-only-key', badTime.transport)
      .readDocuments(input)).rejects.toMatchObject({ code: 'SCHEMA_CHANGED' })
    const unconfirmed = fixture({ docs: [document({ fnsFlcStatus: 'ERROR' })] })
    const result = await new FirstOfdFiscalReader('read-only-key', unconfirmed.transport)
      .readDocuments(input)
    expect(result.receipts[0]!.fiscalValidity).toBe('not_confirmed')
  })

  it('rejects a historically valid key whose time grant excludes the requested period', async () => {
    const f = fixture({ timeGrant: '2026-11-01T00:00:00/2026-11-10T00:00:00' })
    await expect(new FirstOfdFiscalReader('read-only-key', f.transport)
      .readDocuments(input)).rejects.toMatchObject({ code: 'ACCESS_DENIED' })
    expect(f.calls.some((call) => call.path.endsWith('/documents'))).toBe(false)
  })

  it('does not read outside a broad all-registers consent window', async () => {
    const accepted = fixture({ accessToAllKkms: true })
    await expect(new FirstOfdFiscalReader('read-only-key', accepted.transport)
      .readDocuments(input)).resolves.toHaveProperty('receipts')
    const denied = fixture({
      accessToAllKkms: true,
      timeGrant: '2026-01-01T00:00:00/2026-11-17T00:00:00',
    })
    await expect(new FirstOfdFiscalReader('read-only-key', denied.transport)
      .readDocuments(input)).rejects.toMatchObject({ code: 'ACCESS_DENIED' })
  })

  it('never forwards a token to non-OFD domains or untrusted origin redirects', () => {
    expect(() => new FirstOfdFiscalReader(
      'read-only-key', fixture().transport, 'https://universal-api.1-ofd.ru.evil.test',
    )).toThrow()
    expect(() => new FirstOfdFiscalReader(
      'read-only-key', fixture().transport, 'http://universal-api.1-ofd.ru',
    )).toThrow()
    expect(() => new FirstOfdFiscalReader(
      'read-only-key', fixture().transport, 'https://universal-api.1-ofd.ru/path',
    )).toThrow()
  })

  it('requires explicit organisation/KKM scope and bounded windows', async () => {
    const transport = fixture().transport
    const reader = new FirstOfdFiscalReader('read-only-key', transport)
    await expect(reader.readDocuments({ ...input, organisationKey: '../bad' }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(reader.readDocuments({ ...input, kkmRegId: '../outside' }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(reader.readDocuments({
      ...input,
      fromInsDate: new Date('2026-01-01T00:00:00Z'),
      toInsDate: new Date('2026-11-18T00:00:00Z'),
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })
})
