import { RestHttpError, type JsonResponse, type SafeRequest } from './http'
import type { SembleTransport } from './semble'

type FakeSembleResource = 'users' | 'products' | 'bookings'
type FakeRow = Record<string, unknown> & { id: string; createdAt: string; updatedAt: string }

const START = Date.parse('2026-01-01T00:00:00.000Z')

export class FakeSemble {
  readonly rows = new Map<FakeSembleResource, FakeRow[]>([
    ['users', []],
    ['products', []],
    ['bookings', []],
  ])
  readonly requests: SafeRequest[] = []
  readonly practice = {
    id: 'practice-1',
    timezone: 'Europe/London',
    locations: [
      { id: 'room-1', groupId: 'site-1', name: 'Room 1' },
      { id: 'room-2', groupId: 'site-1', name: 'Room 2' },
    ],
    appointmentTypes: [
      { id: 'appt-type-1', title: 'Consultation' },
      { id: 'appt-type-2', title: 'Review' },
    ],
  }
  private clock = START
  private sequence = 0
  private failure: 'rate' | 'network' | null = null

  tick(): string {
    this.clock += 1_000
    return new Date(this.clock).toISOString()
  }

  add(resource: FakeSembleResource, extra: Record<string, unknown> = {}): FakeRow {
    const at = this.tick()
    const id = `${resource}-${++this.sequence}`
    const row: FakeRow = {
      id,
      createdAt: at,
      updatedAt: at,
      ...(resource === 'users'
        ? { fullName: `User ${this.sequence}`, isDoctor: true, role: 'Clinician', deleted: false }
        : {}),
      ...(resource === 'products'
        ? {
            name: `Service ${this.sequence}`,
            itemCode: `S-${this.sequence}`,
            status: 'ACTIVE',
            productType: 'SERVICE',
          }
        : {}),
      ...(resource === 'bookings'
        ? {
            deleted: false,
            start: '2026-02-01T10:00:00.000Z',
            end: '2026-02-01T10:30:00.000Z',
            status: 'BOOKED',
            doctor: { id: 'users-1' },
            location: { id: 'room-1' },
            appointment: { id: 'appt-type-1' },
          }
        : {}),
      ...extra,
    }
    this.rows.get(resource)!.push(row)
    return row
  }

  update(row: FakeRow, extra: Record<string, unknown> = {}): FakeRow {
    row.updatedAt = this.tick()
    Object.assign(row, extra)
    return row
  }

  injectRateLimit() {
    this.failure = 'rate'
  }

  injectTransientFailure() {
    this.failure = 'network'
  }

  private response(body: unknown, status = 200, headers: Record<string, string> = {}): JsonResponse {
    return {
      status,
      headers,
      body,
      bytes: JSON.stringify(body).length,
      durationMs: 1,
    }
  }

  private updatedRows(rows: FakeRow[], options: unknown): FakeRow[] {
    if (!options || typeof options !== 'object' || Array.isArray(options)) return rows
    const range = (options as Record<string, unknown>)['updatedAt']
    if (!range || typeof range !== 'object' || Array.isArray(range)) return rows
    const start = (range as Record<string, unknown>)['start']
    const end = (range as Record<string, unknown>)['end']
    return rows.filter((row) => {
      const at = Date.parse(row.updatedAt)
      return (
        (typeof start !== 'string' || at >= Date.parse(start)) &&
        (typeof end !== 'string' || at <= Date.parse(end))
      )
    })
  }

  private includeDeleted(rows: FakeRow[], options: unknown): FakeRow[] {
    const include =
      !!options &&
      typeof options === 'object' &&
      !Array.isArray(options) &&
      (options as Record<string, unknown>)['includeDeleted'] === true
    return include ? rows : rows.filter((row) => row['deleted'] !== true)
  }

  private offsetPage(rows: FakeRow[], pagination: unknown) {
    const input =
      pagination && typeof pagination === 'object' && !Array.isArray(pagination)
        ? (pagination as Record<string, unknown>)
        : {}
    const page = Number(input['page'] ?? 1)
    const pageSize = Number(input['pageSize'] ?? 30)
    const start = (page - 1) * pageSize
    return {
      data: rows.slice(start, start + pageSize),
      pageInfo: {
        page,
        pageSize,
        hasMore: start + pageSize < rows.length,
      },
    }
  }

  private productPage(rows: FakeRow[], cursorPagination: unknown) {
    const input =
      cursorPagination && typeof cursorPagination === 'object' && !Array.isArray(cursorPagination)
        ? (cursorPagination as Record<string, unknown>)
        : {}
    const pageSize = Number(input['pageSize'] ?? 30)
    const cursor = typeof input['cursor'] === 'string' ? input['cursor'] : undefined
    let start = 0
    if (cursor) {
      const index = rows.findIndex((row) => row.id === cursor)
      if (index < 0) return null
      start = index + 1
    }
    return {
      data: rows.slice(start, start + pageSize),
      pageInfo: { pageSize, hasMore: start + pageSize < rows.length },
    }
  }

  transport: SembleTransport = async (request) => {
    this.requests.push(request)
    if (this.failure === 'network') {
      this.failure = null
      throw new RestHttpError('NETWORK')
    }
    if (this.failure === 'rate') {
      this.failure = null
      return this.response({ error: 'rate limited' }, 429, { 'retry-after': '5' })
    }

    const token = request.headers['x-token'] ?? ''
    if (token.startsWith('invalid-')) return this.response({ error: 'invalid token' }, 401)
    if (token.startsWith('expired-'))
      return this.response({
        errors: [{ message: 'token expired', extensions: { code: 'TOKEN_EXPIRED' } }],
      })
    if (token.startsWith('revoked-'))
      return this.response({
        errors: [{ message: 'token revoked', extensions: { code: 'TOKEN_REVOKED' } }],
      })
    if (token.startsWith('scope-')) return this.response({ error: 'permission missing' }, 403)
    if (!token.startsWith('valid-')) return this.response({ error: 'invalid token' }, 401)

    if (request.method !== 'POST' || !request.body)
      return this.response({ error: 'POST required' }, 400)
    let body: Record<string, unknown>
    try {
      body = JSON.parse(request.body) as Record<string, unknown>
    } catch {
      return this.response({ error: 'invalid json' }, 400)
    }
    const query = typeof body['query'] === 'string' ? body['query'] : ''
    const variables =
      body['variables'] && typeof body['variables'] === 'object' && !Array.isArray(body['variables'])
        ? (body['variables'] as Record<string, unknown>)
        : {}

    if (query.includes('AeraSemblePractice'))
      return this.response({ data: { practice: this.practice } })

    if (query.includes('AeraSembleUsers')) {
      let rows = [...this.rows.get('users')!]
      rows = this.updatedRows(rows, variables['options'])
      rows = this.includeDeleted(rows, variables['options'])
      rows.sort((a, b) =>
        a.updatedAt === b.updatedAt ? a.id.localeCompare(b.id) : a.updatedAt.localeCompare(b.updatedAt),
      )
      return this.response({
        data: { users: this.offsetPage(rows, variables['pagination']) },
      })
    }

    if (query.includes('AeraSembleProducts')) {
      let rows = this.updatedRows([...this.rows.get('products')!], variables['options'])
      rows = rows.sort((a, b) => a.id.localeCompare(b.id))
      const page = this.productPage(rows, variables['cursorPagination'])
      if (!page)
        return this.response({
          errors: [{ message: 'invalid cursor', extensions: { code: 'BAD_USER_INPUT' } }],
        })
      return this.response({ data: { products: page } })
    }

    if (query.includes('AeraSembleBookings')) {
      let rows = [...this.rows.get('bookings')!]
      rows = this.updatedRows(rows, variables['options'])
      rows = this.includeDeleted(rows, variables['options'])
      const dateRange = variables['dateRange']
      if (dateRange && typeof dateRange === 'object' && !Array.isArray(dateRange)) {
        const start = (dateRange as Record<string, unknown>)['start']
        const end = (dateRange as Record<string, unknown>)['end']
        rows = rows.filter((row) => {
          const at = Date.parse(String(row['start'] ?? ''))
          return (
            (typeof start !== 'string' || at >= Date.parse(start)) &&
            (typeof end !== 'string' || at <= Date.parse(end))
          )
        })
      }
      rows.sort((a, b) =>
        a.updatedAt === b.updatedAt ? a.id.localeCompare(b.id) : a.updatedAt.localeCompare(b.updatedAt),
      )
      return this.response({
        data: { bookings: this.offsetPage(rows, variables['pagination']) },
      })
    }

    return this.response({
      errors: [{ message: 'unknown operation', extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }],
    })
  }
}
