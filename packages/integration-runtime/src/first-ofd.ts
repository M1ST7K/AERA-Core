import { createHash } from 'node:crypto'
import { toMinorUnits } from '@aera/connector-sdk'

const ORIGIN = 'https://universal-api.1-ofd.ru'
const ORGANISATION = /^\d{10,12}(?:\.\d{9})?$/
const KKM = /^\d{1,32}$/
// Provider samples include ISO UTC timestamps WITHOUT fractional seconds.
const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/
const LOCAL = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?$/
const DOCUMENT_LIMIT = 2_000
const RESPONSE_BYTES = 5 * 1024 * 1024
const MAX_WINDOW_MS = 7 * 86_400_000

export type FiscalReceiptItem = {
  /** Position, not an automatically inferred or shared product id. */
  position: number
  name: string
  quantity: number
  priceMinor: number
  amountMinor: number
  vatRateCode: number | null
}

export type FiscalReceipt = {
  /** Tenant/source scoped when persisted; unique fiscal identity within one organisation. */
  providerId: string
  fiscalDriveNumber: string
  fiscalDocumentNumber: number
  fiscalSign: string
  kkmRegId: string
  operation: 'sale' | 'sale_refund' | 'expense' | 'expense_refund'
  totalMinor: number
  /** The cash register gives local wall-clock time WITHOUT timezone; never parse as UTC. */
  cashRegisterLocalTime: string
  /** When the OFD ingested the fiscal document, verifiably UTC. NOT sale time. */
  ofdReceivedAtUtc: string
  fnsFlcStatus: string | null
  /** Absence of FNS acceptance evidence is not a verified receipt. */
  fiscalValidity: 'accepted' | 'not_confirmed'
  items: FiscalReceiptItem[] | null
  itemsCoverage: 'provided' | 'not_available'
  /** Always remain distinct from bank/card transactions until explicitly linked by provider ID. */
  linkedPaymentId: null
}

export type FirstOfdBatch = {
  receipts: FiscalReceipt[]
  fromInsDate: string
  toInsDate: string
  /** The documented endpoint lacks a proven total-count/cursor. Never claim exhaustive coverage. */
  coverage: 'unverified_no_pagination'
}

export class FirstOfdError extends Error {
  constructor(readonly code:
    'INVALID_INPUT' | 'ACCESS_DENIED' | 'NOMENCLATURE_NOT_GRANTED' |
    'INVALID_CREDENTIALS' | 'PROVIDER_UNAVAILABLE' | 'SCHEMA_CHANGED' |
    'INCOMPLETE_WINDOW') {
    super(`First OFD read: ${code}`)
    this.name = 'FirstOfdError'
  }
}
const die = (code: FirstOfdError['code']): never => { throw new FirstOfdError(code) }
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? v as Record<string, unknown>
    : die('SCHEMA_CHANGED')
const requiredDigits = (v: unknown): string =>
  typeof v === 'string' && /^\d{1,32}$/.test(v)
    ? v
    : typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
      ? String(v)
      : die('SCHEMA_CHANGED')
const natural = (v: unknown): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
    ? v : die('SCHEMA_CHANGED')
const rub = (v: unknown): number => {
  const minor = toMinorUnits(v, 'major', 'RUB')
  return minor !== undefined && minor >= 0 ? minor : die('SCHEMA_CHANGED')
}
const utc = (v: unknown): string => {
  if (typeof v !== 'string' || !UTC.test(v) || !Number.isFinite(Date.parse(v)))
    return die('SCHEMA_CHANGED')
  const normalized = new Date(v).toISOString()
  // Date.parse may normalize invalid calendar dates, never silently accept them.
  if (normalized.slice(0, 10) !== v.slice(0, 10)) return die('SCHEMA_CHANGED')
  return normalized
}
const local = (v: unknown): string => {
  if (typeof v !== 'string' || !LOCAL.test(v)) return die('SCHEMA_CHANGED')
  // Interpret the wall-clock components as UTC ONLY to validate the calendar.
  // Never serialize the resulting instant as a paidAt or OFD UTC timestamp.
  const asUtc = Date.parse(v + 'Z')
  if (!Number.isFinite(asUtc) ||
    new Date(asUtc).toISOString().slice(0, 19) !== v.slice(0, 19))
    return die('SCHEMA_CHANGED')
  return v
}

function sanitizeReceipt(value: unknown, organisation: string, cashRegister: string): FiscalReceipt {
  const document = record(value)
  const ticket = record(document['ticket'])
  const operationCode = ticket['operationType']
  const operation = operationCode === 1 ? 'sale' : operationCode === 2
    ? 'sale_refund' : operationCode === 3 ? 'expense'
      : operationCode === 4 ? 'expense_refund' : die('SCHEMA_CHANGED')
  const fiscalDriveNumber = requiredDigits(document['fiscalDriveNumber'])
  const fiscalDocumentNumber = natural(document['fiscalDocumentNumber'])
  const fiscalSign = requiredDigits(document['fiscalSign'])
  const kkmRegId = requiredDigits(document['kkmRegId'])
  if (kkmRegId !== cashRegister) return die('SCHEMA_CHANGED')
  const cashRegisterLocalTime = local(document['transactionDate'])
  const ofdReceivedAtUtc = utc(document['insertedAt'])
  const totalMinor = rub(ticket['totalSum'])
  const status = document['fnsFlcStatus']
  const fnsFlcStatus = typeof status === 'string' && /^[A-Z_]{1,32}$/.test(status)
    ? status : null
  const rawItems = ticket['items']
  let items: FiscalReceiptItem[] | null = null
  if (rawItems !== undefined && rawItems !== null) {
    if (!Array.isArray(rawItems) || rawItems.length > 1_000)
      return die('SCHEMA_CHANGED')
    items = rawItems.map((entry, position): FiscalReceiptItem => {
      const item = record(entry)
      const name = item['name']
      const quantity = item['quantity']
      const vatRate = item['ndsRate']
      if (typeof name !== 'string' || !name.trim() ||
        name.length > 250 || /[\u0000-\u001f\u007f]/.test(name) ||
        typeof quantity !== 'number' || !Number.isFinite(quantity) ||
        quantity <= 0 || quantity > 1_000_000)
        return die('SCHEMA_CHANGED')
      return {
        position,
        name: name.trim(),
        quantity,
        priceMinor: rub(item['price']),
        amountMinor: rub(item['sum']),
        vatRateCode: typeof vatRate === 'number' && Number.isSafeInteger(vatRate)
          ? vatRate : null,
      }
    })
  }
  // A missing array is *not* an empty basket. The OFD may have withheld it
  // because the merchant did not grant the nomenclature role.
  const count = ticket['itemsCount']
  if (items && typeof count === 'number' && count !== items.length)
    return die('SCHEMA_CHANGED')
  if (!items && typeof count === 'number' && count > 0)
    return die('NOMENCLATURE_NOT_GRANTED')
  const providerId = createHash('sha256')
    .update(`1ofd:${organisation}:${fiscalDriveNumber}:${fiscalDocumentNumber}:${fiscalSign}`)
    .digest('hex')
  return {
    providerId,
    fiscalDriveNumber,
    fiscalDocumentNumber,
    fiscalSign,
    kkmRegId,
    operation,
    totalMinor,
    cashRegisterLocalTime,
    ofdReceivedAtUtc,
    fnsFlcStatus,
    fiscalValidity: fnsFlcStatus === 'OK' ? 'accepted' : 'not_confirmed',
    items,
    itemsCoverage: items ? 'provided' : 'not_available',
    linkedPaymentId: null,
  }
}

export type FirstOfdTransport = (url: string, init: RequestInit) => Promise<Response>
const productionTransport: FirstOfdTransport = (url, init) =>
  fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000) })

/**
 * Read-only (GET) fiscal document adapter to 1-OFD.
 * It never treats fiscal receipts as a second bank payment.
 * The user's OFD API key must be obtained with explicit per-organisation consent.
 */
export class FirstOfdFiscalReader {
  constructor(
    private readonly apiKey: string,
    private readonly transport: FirstOfdTransport = productionTransport,
    /** Server-only, provider-verified origin; never accept this from an API request. */
    private readonly apiOrigin: string = ORIGIN,
  ) {
    if (!apiKey || apiKey.length > 4_096 || /[\u0000-\u001f\u007f]/.test(apiKey))
      die('INVALID_INPUT')
    const parsed = new URL(apiOrigin)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password ||
      parsed.pathname !== '/' || parsed.search || parsed.hash ||
      !/^(?:[a-z0-9-]+\.)*1-ofd\.ru$/i.test(parsed.hostname) ||
      parsed.port)
      die('INVALID_INPUT')
  }

  private async json(path: string, init: RequestInit): Promise<Record<string, unknown>> {
    const url = new URL(path, this.apiOrigin)
    if (url.origin !== new URL(this.apiOrigin).origin) die('INVALID_INPUT')
    let response: Response
    try { response = await this.transport(url.href, init) } catch {
      return die('PROVIDER_UNAVAILABLE')
    }
    if (response.status === 401) return die('INVALID_CREDENTIALS')
    if (response.status === 403) return die('ACCESS_DENIED')
    if (!response.ok) return die('PROVIDER_UNAVAILABLE')
    if (Number(response.headers.get('content-length') ?? '0') > RESPONSE_BYTES)
      return die('INCOMPLETE_WINDOW')
    const reader = response.body?.getReader()
    if (!reader) return die('SCHEMA_CHANGED')
    let bytes = 0
    const chunks: Buffer[] = []
    for (;;) {
      let part: ReadableStreamReadResult<Uint8Array>
      try { part = await reader.read() } catch { return die('PROVIDER_UNAVAILABLE') }
      if (part.done) break
      bytes += part.value.byteLength
      if (bytes > RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined)
        return die('INCOMPLETE_WINDOW')
      }
      chunks.push(Buffer.from(part.value))
    }
    try { return record(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
    catch { return die('SCHEMA_CHANGED') }
  }

  private async authorization(): Promise<string> {
    const data = await this.json('/api/auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ apiKey: this.apiKey }),
    })
    const token = data['token']
    if (typeof token !== 'string' ||
      !/^Bearer [A-Za-z0-9_\-.]{16,4096}$/.test(token))
      return die('SCHEMA_CHANGED')
    return token
  }

  async readDocuments(input: {
    organisationKey: string
    kkmRegId: string
    fromInsDate: Date
    toInsDate: Date
  }): Promise<FirstOfdBatch> {
    const { organisationKey, kkmRegId, fromInsDate, toInsDate } = input
    if (!ORGANISATION.test(organisationKey) || !KKM.test(kkmRegId))
      die('INVALID_INPUT')
    const from = fromInsDate.getTime()
    const to = toInsDate.getTime()
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from ||
      to - from > MAX_WINDOW_MS || from > Date.now() + 60_000 ||
      fromInsDate.toISOString() === toInsDate.toISOString())
      die('INVALID_INPUT')
    const token = await this.authorization()
    const headers = { Authorization: token, Accept: 'application/json' }
    const permissions = await this.json(
      `/api/rent/v2/${organisationKey}/permissions`,
      { method: 'GET', headers },
    )
    const caps = typeof permissions['capabilities'] === 'string'
      ? new Set(permissions['capabilities'].split('|').map((x) => x.trim()))
      : new Set<string>()
    if (!caps.has('universal-api.transactions')) die('ACCESS_DENIED')
    if (!caps.has('universal-api.nomenclature'))
      die('NOMENCLATURE_NOT_GRANTED')
    // Scope is bounded not just to an organisation, but also to an authorised
    // cash-register and time period. Provider intervals may be LOCAL without a
    // timezone; require a conservative one-day margin to avoid misinterpreting
    // local wall clock as UTC. A wide grant allows normal historical reads.
    const grantedInterval = permissions['accessToAllKkms'] === true
      ? record(permissions['allKkmsPermissions'])['globalInterval']
      : record(permissions['kkmTimePermissions'])[kkmRegId]
    if (typeof grantedInterval !== 'string' || grantedInterval.length > 100)
      die('ACCESS_DENIED')
    const parts = grantedInterval.split('/')
    if (parts.length !== 2) die('ACCESS_DENIED')
    const parseGrant = (part: string): { at: number; hasTimezone: boolean } => {
      if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)?)?$/.test(part))
        return die('ACCESS_DENIED')
      const hasTime = part.includes('T')
      const explicitTimezone = /(?:Z|[+-]\d\d:\d\d)$/i.test(part)
      const wall = hasTime ? part.slice(0, 19) : part + 'T00:00:00'
      const validationInstant = Date.parse(wall + 'Z')
      if (!Number.isFinite(validationInstant) ||
        new Date(validationInstant).toISOString().slice(0, 19) !== wall)
        return die('ACCESS_DENIED')
      const text = explicitTimezone ? part : hasTime ? part + 'Z' : wall + 'Z'
      const at = Date.parse(text)
      if (!Number.isFinite(at)) return die('ACCESS_DENIED')
      return { at, hasTimezone: explicitTimezone }
    }
    const grantStart = parseGrant(parts[0]!)
    const grantEnd = parseGrant(parts[1]!)
    if (grantEnd.at <= grantStart.at) die('ACCESS_DENIED')
    const startMargin = grantStart.hasTimezone ? 0 : 86_400_000
    const endMargin = grantEnd.hasTimezone ? 0 : 86_400_000
    if (from < grantStart.at + startMargin || to > grantEnd.at - endMargin)
      die('ACCESS_DENIED')
    const url = new URL(`/api/rent/v2/organisations/${organisationKey}/documents`, this.apiOrigin)
    url.searchParams.set('kkmRegId', kkmRegId)
    url.searchParams.set('fromInsDate', new Date(from).toISOString())
    url.searchParams.set('toInsDate', new Date(to).toISOString())
    url.searchParams.set('transactionTypes', 'TICKET')
    const body = await this.json(url.href, { method: 'GET', headers })
    if (body['kkmRegId'] !== kkmRegId || !Array.isArray(body['documents']) ||
      body['documents'].length > DOCUMENT_LIMIT)
      die('INCOMPLETE_WINDOW')
    const ids = new Set<string>()
    const receipts: FiscalReceipt[] = []
    for (const doc of body['documents']) {
      const fiscal = sanitizeReceipt(doc, organisationKey, kkmRegId)
      // No silent deduplication of two fiscal documents with distinct ids, ever.
      if (ids.has(fiscal.providerId))
        die('SCHEMA_CHANGED')
      ids.add(fiscal.providerId)
      // OFD arrival in the requested window, cash local time is not comparable.
      const arrived = Date.parse(fiscal.ofdReceivedAtUtc)
      if (arrived < from || arrived > to)
        die('SCHEMA_CHANGED')
      receipts.push(fiscal)
    }
    return {
      receipts,
      fromInsDate: new Date(from).toISOString(),
      toInsDate: new Date(to).toISOString(),
      coverage: 'unverified_no_pagination',
    }
  }
}
