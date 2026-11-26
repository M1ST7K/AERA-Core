import { createTBankTlsTransport } from './tls'

/** Fixed-origin, read-only T-Business transport. */
export type TBankTransport = (url: string, init: RequestInit) => Promise<Response>
/** Trusts the Russian root CA for these requests only and refuses any other origin. */
const fetchTBank: TBankTransport = createTBankTlsTransport({
  origin: 'https://business.tbank.ru',
  timeoutMs: 15_000,
  maxResponseBytes: 5 * 1024 * 1024,
})

const ORIGIN = 'https://business.tbank.ru/openapi'
const MAX_OPERATIONS = 1_000
const MAX_TERMINAL_PAGES = 100
const MAX_SYNC_DAYS = 31
const ONE_DAY_MS = 86_400_000
const ONE_SECOND_MS = 1_000
const MIN_PROVIDER_LAG_MS = 2 * 60 * 60 * 1_000
const SAFE_TERMINAL = /^[A-Za-z0-9_-]{1,128}$/

/**
 * T-Business trade acquiring, not the AERA subscription payment client.
 * This boundary is read-only. It NEVER authorizes a sale, refunds or transfers money.
 * Separate source / tenant credentials must be retrieved from the server-side vault.
 */
export type TBankTacqOperation = {
  id: string
  terminalKey: string
  rrn: string | null
  transactionDate: string
  amountMinor: number
  kind: 'sale' | 'refund' | 'unknown'
  /** Bank operation status is not by itself proof of paid/settled revenue. */
  providerStatus: string | null
  currency: string | null
}

export type TBankTacqBatch = {
  operations: TBankTacqOperation[]
  from: string
  until: string
  /** Provider can take two hours to publish transactions. */
  coverage: 'complete_window' | 'provisional_recent'
}

export type TBankTacqTerminal = { key: string; id: string | null }

export class TBankTacqError extends Error {
  constructor(readonly code: 'INVALID_INPUT' | 'SCHEMA_CHANGED' | 'INCOMPLETE_WINDOW' | 'AUTH_INVALID' | 'AUTH_SCOPE_MISSING' | 'RATE_LIMITED' | 'PROVIDER_UNAVAILABLE') {
    super(`T-Bank trade acquiring: ${code}`)
    this.name = 'TBankTacqError'
  }
}

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TBankTacqError('SCHEMA_CHANGED')
  return value as Record<string, unknown>
}

const nonempty = (value: unknown): string | null => {
  if (typeof value === 'string' && value.trim()) return value
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  return null
}

const utc = (value: number): string => new Date(value).toISOString().replace('.000Z', 'Z')

const operation = (value: unknown, terminalKey: string): TBankTacqOperation => {
  const data = record(value)
  const rrn = nonempty(data['rrn'])
  const operationId = nonempty(data['operationId'])
  const date = nonempty(data['transactionDate'])
  const kind = data['type']
  const amount = data['amount']
  const currency = nonempty(data['currency'])
  const status = nonempty(data['operationStatus']) ?? nonempty(data['status'])
  if (
    (!rrn && !operationId) ||
    !date ||
    !Number.isFinite(Date.parse(date)) ||
    typeof amount !== 'number' ||
    !Number.isSafeInteger(amount) ||
    amount < 0
  ) throw new TBankTacqError('SCHEMA_CHANGED')

  // An RRN can recur for a partial refund. Never use it alone as an id.
  const id = operationId ?? `${rrn}:${new Date(date).toISOString()}:${String(kind)}:${amount}`
  return {
    id: `${terminalKey}:${id}`,
    terminalKey,
    rrn,
    transactionDate: new Date(date).toISOString(),
    amountMinor: amount,
    kind: kind === 'Debit' ? 'sale' : kind === 'Credit' ? 'refund' : 'unknown',
    providerStatus: status,
    currency,
  }
}

const waitDefault = (milliseconds: number) =>
  new Promise<void>((resolve) => { setTimeout(resolve, milliseconds) })

export class TBankTacqReader {
  private nextAllowedAt = 0
  private queued: Promise<void> = Promise.resolve()

  constructor(
    private readonly token: string,
    private readonly transport: TBankTransport = fetchTBank,
    private readonly clock: () => number = Date.now,
    private readonly wait: (milliseconds: number) => Promise<void> = waitDefault,
    private readonly scopedRequestGate?: (send: () => Promise<Response>) => Promise<Response>,
  ) {
    if (!token || token.trim() !== token || /[\r\n]/.test(token))
      throw new TBankTacqError('INVALID_INPUT')
  }

  /**
   * Both T-API acquiring endpoints are limited to 1 request/s.
   * Serializing requests on this reader avoids same-process concurrent bursts.
   * Distributed workers still need a workspace/credential-scoped rate gate.
   */
  private async get(path: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    let release!: () => void
    const previous = this.queued
    this.queued = new Promise<void>((resolve) => { release = resolve })
    await previous
    try {
      const remaining = this.nextAllowedAt - this.clock()
      if (remaining > 0) await this.wait(remaining)
      this.nextAllowedAt = this.clock() + ONE_SECOND_MS
      const url = new URL(`${ORIGIN}${path}`)
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
      const send = () => this.transport(url.href, {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' },
      })
      const response = await (this.scopedRequestGate
        ? this.scopedRequestGate(send)
        : send()
      ).catch(() => { throw new TBankTacqError('PROVIDER_UNAVAILABLE') })
      if (response.status === 401) throw new TBankTacqError('AUTH_INVALID')
      if (response.status === 403) throw new TBankTacqError('AUTH_SCOPE_MISSING')
      if (response.status === 429) throw new TBankTacqError('RATE_LIMITED')
      if (!response.ok) throw new TBankTacqError('PROVIDER_UNAVAILABLE')
      // The provider reply is untrusted. Limit the body BEFORE allocating JSON.
      const reader = response.body?.getReader()
      if (!reader) throw new TBankTacqError('SCHEMA_CHANGED')
      const chunks: Buffer[] = []
      let bytes = 0
      while (true) {
        const { done, value } = await reader.read().catch(() => {
          throw new TBankTacqError('PROVIDER_UNAVAILABLE')
        })
        if (done) break
        bytes += value.byteLength
        if (bytes > 4 * 1024 * 1024) {
          await reader.cancel().catch(() => undefined)
          throw new TBankTacqError('PROVIDER_UNAVAILABLE')
        }
        chunks.push(Buffer.from(value))
      }
      let body: unknown
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        throw new TBankTacqError('SCHEMA_CHANGED')
      }
      return record(body)
    } finally {
      release()
    }
  }

  async listTerminals(): Promise<TBankTacqTerminal[]> {
    const terminals: TBankTacqTerminal[] = []
    const seen = new Set<string>()
    for (let page = 0; page < MAX_TERMINAL_PAGES; page++) {
      const data = await this.get('/api/v1/tacq/terminals', { page: String(page), size: '100' })
      if (!Array.isArray(data['terminals'])) throw new TBankTacqError('SCHEMA_CHANGED')
      const items = data['terminals']
      if (items.length > 100) throw new TBankTacqError('SCHEMA_CHANGED')
      for (const item of items) {
        const row = record(item)
        const key = nonempty(row['key'])
        if (!key || !SAFE_TERMINAL.test(key) || seen.has(key))
          throw new TBankTacqError('SCHEMA_CHANGED')
        seen.add(key)
        terminals.push({ key, id: nonempty(row['id']) })
      }
      // Some versions publish 'last', others 'totalPages'; no silent truncation.
      if (data['last'] === true) return terminals
      if (typeof data['totalPages'] === 'number') {
        if (!Number.isSafeInteger(data['totalPages']) || data['totalPages'] <= page)
          throw new TBankTacqError('SCHEMA_CHANGED')
        if (page + 1 === data['totalPages']) return terminals
      } else if (data['last'] !== false && items.length < 100) {
        return terminals
      }
      if (items.length === 0) throw new TBankTacqError('SCHEMA_CHANGED')
    }
    throw new TBankTacqError('INCOMPLETE_WINDOW')
  }

  /** Range is [from, until) with second resolution and no holes/overlaps. */
  async readOperations(terminalKey: string, from: Date, until: Date): Promise<TBankTacqBatch> {
    if (!SAFE_TERMINAL.test(terminalKey)) throw new TBankTacqError('INVALID_INPUT')
    const start = from.getTime()
    const end = until.getTime()
    if (
      !Number.isFinite(start) || !Number.isFinite(end) ||
      start % ONE_SECOND_MS !== 0 || end % ONE_SECOND_MS !== 0 ||
      end <= start || end - start > MAX_SYNC_DAYS * ONE_DAY_MS ||
      end > this.clock() + ONE_DAY_MS
    ) throw new TBankTacqError('INVALID_INPUT')
    const operations: TBankTacqOperation[] = []
    const seen = new Set<string>()
    const read = async (a: number, b: number): Promise<void> => {
      // The inclusive till timestamp must be at least one second before the next window.
      const data = await this.get(
        `/api/v1/tacq/operations/terminal/${terminalKey}`,
        { from: utc(a), till: utc(b - ONE_SECOND_MS), limit: String(MAX_OPERATIONS) },
      )
      if (!Array.isArray(data['operations'])) throw new TBankTacqError('SCHEMA_CHANGED')
      const rows = data['operations']
      if (rows.length >= MAX_OPERATIONS) {
        // No pagination exists. Split dense windows; never silently drop the 1001st record.
        const span = Math.floor((b - a) / (2 * ONE_SECOND_MS)) * ONE_SECOND_MS
        if (span < ONE_SECOND_MS || b - a <= ONE_SECOND_MS)
          throw new TBankTacqError('INCOMPLETE_WINDOW')
        await read(a, a + span)
        await read(a + span, b)
        return
      }
      for (const row of rows) {
        const parsed = operation(row, terminalKey)
        const at = Date.parse(parsed.transactionDate)
        if (at < a || at >= b) throw new TBankTacqError('SCHEMA_CHANGED')
        if (seen.has(parsed.id)) throw new TBankTacqError('SCHEMA_CHANGED')
        seen.add(parsed.id)
        operations.push(parsed)
      }
    }
    for (let a = start; a < end; a += ONE_DAY_MS)
      await read(a, Math.min(a + ONE_DAY_MS, end))
    return {
      operations,
      from: utc(start),
      until: utc(end),
      coverage: end > this.clock() - MIN_PROVIDER_LAG_MS
        ? 'provisional_recent'
        : 'complete_window',
    }
  }
}
