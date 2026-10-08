import type { AmoResponse, AmoTransport } from './transport'

/** Test-only in-memory amoCRM API. Not exported from the package entry point. */

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
export const jwt = (claims: object) => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.sig`

type Row = Record<string, unknown> & { id: number; updated_at?: number }

export class FakeAmo {
  clock: number
  users: Row[] = []
  contacts: Row[] = []
  leads: Row[] = []
  /** Tokens amoCRM accepts. */
  accepted = new Set<string>()
  requests: string[] = []
  private failNext: 'rate' | 'transient' | null = null

  constructor(nowSeconds: number) {
    this.clock = nowSeconds
  }

  injectRateLimit() {
    this.failNext = 'rate'
  }
  injectTransientFailure() {
    this.failNext = 'transient'
  }

  tick() {
    this.clock += 1
    return this.clock
  }

  addLead(fields: Partial<Row> = {}): Row {
    const at = this.tick()
    const row: Row = {
      id: 10_000 + this.leads.length + 1,
      name: 'Сделка (имя не передаётся в AERA)',
      price: 15_000,
      pipeline_id: 1,
      status_id: 11,
      responsible_user_id: 501,
      created_at: at,
      updated_at: at,
      _embedded: { contacts: [{ id: 2_001, is_main: true }] },
      ...fields,
    }
    this.leads.push(row)
    return row
  }

  updateLead(id: number, fields: Partial<Row> = {}) {
    const row = this.leads.find((l) => l.id === id)!
    Object.assign(row, fields, { updated_at: this.tick() })
    return row
  }

  transport: AmoTransport = async ({ url, headers }) => {
    const parsed = new URL(url)
    this.requests.push(`${parsed.pathname}${parsed.search}`)
    if (this.failNext === 'rate') {
      this.failNext = null
      return { status: 429, headers: { 'retry-after': '3' }, body: null }
    }
    if (this.failNext === 'transient') {
      this.failNext = null
      return { status: 503, headers: {}, body: null }
    }
    const token = (headers['Authorization'] ?? '').replace(/^Bearer /, '')
    if (!this.accepted.has(token))
      return { status: 401, headers: {}, body: { title: 'Unauthorized' } }
    const path = parsed.pathname.replace(/^\/api\/v4\//, '')
    if (path === 'account')
      return { status: 200, headers: {}, body: { id: 1, name: 'Демо-аккаунт', currency: 'RUB' } }
    if (path === 'leads/pipelines')
      return {
        status: 200,
        headers: {},
        body: {
          _embedded: {
            pipelines: [
              {
                id: 1,
                name: 'Продажи',
                _embedded: {
                  statuses: [
                    { id: 10, name: 'Неразобранное', type: 1 },
                    { id: 11, name: 'Первичный контакт', type: 0 },
                    { id: 12, name: 'Переговоры', type: 0 },
                    { id: 142, name: 'Успешно реализовано', type: 0 },
                    { id: 143, name: 'Закрыто и не реализовано', type: 0 },
                  ],
                },
              },
            ],
          },
        },
      }
    const table =
      path === 'users'
        ? this.users
        : path === 'contacts'
          ? this.contacts
          : path === 'leads'
            ? this.leads
            : null
    if (!table) return { status: 404, headers: {}, body: null }
    return this.page(path, table, parsed.searchParams)
  }

  private page(key: string, table: Row[], params: URLSearchParams): AmoResponse {
    const page = Number(params.get('page') ?? '1')
    const limit = Number(params.get('limit') ?? '50')
    const from = params.get('filter[updated_at][from]')
    let rows = [...table]
    if (from !== null) rows = rows.filter((r) => (r.updated_at ?? 0) >= Number(from))
    if (params.get('order[updated_at]') === 'asc')
      rows.sort((a, b) => (a.updated_at ?? 0) - (b.updated_at ?? 0) || a.id - b.id)
    const slice = rows.slice((page - 1) * limit, page * limit)
    if (slice.length === 0) return { status: 204, headers: {}, body: null }
    const more = page * limit < rows.length
    return {
      status: 200,
      headers: {},
      body: {
        _page: page,
        _links: {
          self: { href: `/api/v4/${key}?page=${page}` },
          ...(more ? { next: { href: `/api/v4/${key}?page=${page + 1}` } } : {}),
        },
        _embedded: { [key]: slice },
      },
    }
  }
}
