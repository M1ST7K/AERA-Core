import { RestHttpError, type JsonResponse, type SafeRequest } from './http'
import type { HealthieTransport } from './healthie'

export type FakeHealthieResource = 'providers' | 'appointment_types' | 'locations' | 'appointments'
export type FakeHealthieRow = Record<string, unknown>

const START = Date.parse('2026-01-01T00:00:00.000Z')
const RESOURCES: FakeHealthieResource[] = [
  'providers',
  'appointment_types',
  'locations',
  'appointments',
]

function header(request: SafeRequest, name: string): string {
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(request.headers))
    if (key.toLowerCase() === wanted) return value
  return ''
}

function pageCursor(index: number): string {
  return `healthie-cursor-${index}`
}

function cursorIndex(value: unknown): number {
  if (typeof value !== 'string') return 0
  const match = /^healthie-cursor-(\d+)$/.exec(value)
  return match ? Number(match[1]) : 0
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): JsonResponse {
  const text = JSON.stringify(body)
  return { status, headers, body, bytes: text.length, durationMs: 1 }
}

function project(resource: FakeHealthieResource, row: FakeHealthieRow, cursor?: string): FakeHealthieRow {
  if (resource === 'providers')
    return {
      id: row['id'],
      full_name: row['full_name'],
      updated_at: row['updated_at'],
    }
  if (resource === 'appointment_types')
    return {
      id: row['id'],
      name: row['name'],
      length: row['length'],
      deleted_at: row['deleted_at'],
      updated_at: row['updated_at'],
      cursor,
    }
  if (resource === 'locations')
    return {
      id: row['id'],
      location: row['location'],
    }
  return {
    id: row['id'],
    user_id: row['user_id'],
    other_party_id: row['other_party_id'],
    appointment_type_id: row['appointment_type_id'],
    appointment_location_id: row['appointment_location_id'],
    date: row['date'],
    end: row['end'],
    pm_status: row['pm_status'],
    created_at: row['created_at'],
    updated_at: row['updated_at'],
    deleted_at: row['deleted_at'],
  }
}

export class FakeHealthie {
  readonly rows = new Map<FakeHealthieResource, FakeHealthieRow[]>(
    RESOURCES.map((resource) => [resource, []]),
  )
  readonly requests: SafeRequest[] = []
  private clock = START
  private sequence = 0
  private failure: 'rate' | 'network' | null = null

  tick(): string {
    this.clock += 1_000
    return new Date(this.clock).toISOString()
  }

  add(resource: FakeHealthieResource, extra: Record<string, unknown> = {}): FakeHealthieRow {
    const sequence = ++this.sequence
    const updatedAt = this.tick()
    const row: FakeHealthieRow =
      resource === 'providers'
        ? {
            id: `provider-${sequence}`,
            full_name: `Provider ${sequence}`,
            updated_at: updatedAt,
            ...extra,
          }
        : resource === 'appointment_types'
          ? {
              id: `type-${sequence}`,
              name: `Appointment Type ${sequence}`,
              length: 60,
              updated_at: updatedAt,
              deleted_at: null,
              ...extra,
            }
          : resource === 'locations'
            ? {
                id: `location-${sequence}`,
                location: `Location ${sequence}`,
                ...extra,
              }
            : {
                id: `appointment-${sequence}`,
                user_id: 10_000 + sequence,
                other_party_id: `provider-1`,
                appointment_type_id: `type-1`,
                appointment_location_id: `location-1`,
                date: '2026-02-01T10:00:00.000Z',
                end: '2026-02-01T11:00:00.000Z',
                pm_status: 'Booked',
                created_at: updatedAt,
                updated_at: updatedAt,
                deleted_at: null,
                ...extra,
              }
    this.rows.get(resource)!.push(row)
    return row
  }

  update(row: FakeHealthieRow, extra: Record<string, unknown> = {}): FakeHealthieRow {
    row['updated_at'] = this.tick()
    Object.assign(row, extra)
    return row
  }

  injectRateLimit() {
    this.failure = 'rate'
  }

  injectTransientFailure() {
    this.failure = 'network'
  }

  private connection(
    resource: FakeHealthieResource,
    rows: FakeHealthieRow[],
    first: number,
    after: unknown,
  ) {
    const start = cursorIndex(after)
    const slice = rows.slice(start, start + first)
    const endIndex = start + slice.length
    return {
      nodes: slice.map((row) => project(resource, row)),
      page_info: {
        has_next_page: endIndex < rows.length,
        end_cursor: slice.length ? pageCursor(endIndex) : null,
      },
    }
  }

  transport: HealthieTransport = async (request) => {
    this.requests.push(request)
    if (this.failure === 'network') {
      this.failure = null
      throw new RestHttpError('NETWORK')
    }
    if (this.failure === 'rate') {
      this.failure = null
      return json(429, { error: 'rate limited' }, { 'retry-after': '7' })
    }

    const authorization = header(request, 'Authorization')
    const source = header(request, 'AuthorizationSource')
    const apiKey = authorization.startsWith('Basic ') ? authorization.slice('Basic '.length) : ''
    if (source !== 'API' || !apiKey) return json(401, { error: 'invalid credentials' })
    if (apiKey.startsWith('expired-'))
      return json(200, {
        errors: [{ message: 'API key expired', extensions: { code: 'TOKEN_EXPIRED' } }],
      })
    if (apiKey.startsWith('revoked-'))
      return json(200, {
        errors: [{ message: 'API key revoked', extensions: { code: 'TOKEN_REVOKED' } }],
      })
    if (apiKey.startsWith('scope-'))
      return json(403, { error: 'forbidden' })
    if (!apiKey.startsWith('valid-')) return json(401, { error: 'invalid credentials' })

    if (!['https://api.gethealthie.com', 'https://staging-api.gethealthie.com'].includes(request.url.origin))
      return json(404, { error: 'not found' })
    if (request.url.pathname !== '/graphql' || request.method !== 'POST')
      return json(404, { error: 'not found' })

    let parsed: { query?: unknown; variables?: unknown }
    try {
      parsed = JSON.parse(request.body ?? '{}') as { query?: unknown; variables?: unknown }
    } catch {
      return json(400, { errors: [{ message: 'invalid json' }] })
    }
    const query = typeof parsed.query === 'string' ? parsed.query : ''
    const variables =
      parsed.variables && typeof parsed.variables === 'object' && !Array.isArray(parsed.variables)
        ? (parsed.variables as Record<string, unknown>)
        : {}
    const first = Math.max(1, Math.min(50, Number(variables['first'] ?? variables['pageSize'] ?? 50)))

    if (query.includes('AeraHealthieProviders')) {
      const rows = [...this.rows.get('providers')!]
      return json(200, {
        data: { organizationMembers: this.connection('providers', rows, first, variables['after']) },
      })
    }

    if (query.includes('AeraHealthieAppointmentTypes')) {
      const rows = [...this.rows.get('appointment_types')!]
      const start = cursorIndex(variables['after'])
      const slice = rows.slice(start, start + first)
      return json(200, {
        data: {
          appointmentTypes: slice.map((row, index) =>
            project('appointment_types', row, pageCursor(start + index + 1)),
          ),
        },
      })
    }

    if (query.includes('AeraHealthieLocations')) {
      const rows = [...this.rows.get('locations')!]
      return json(200, {
        data: { appointmentLocations: this.connection('locations', rows, first, variables['after']) },
      })
    }

    if (query.includes('AeraHealthieAppointments')) {
      let rows = [...this.rows.get('appointments')!]
      const startDate = typeof variables['startDate'] === 'string' ? Date.parse(variables['startDate']) : NaN
      const endDate = typeof variables['endDate'] === 'string' ? Date.parse(variables['endDate']) : NaN
      if (!Number.isNaN(startDate))
        rows = rows.filter((row) => Date.parse(String(row['date'] ?? '')) >= startDate)
      if (!Number.isNaN(endDate))
        rows = rows.filter((row) => Date.parse(String(row['date'] ?? '')) <= endDate)
      rows.sort((a, b) => {
        const at = Date.parse(String(a['updated_at'] ?? ''))
        const bt = Date.parse(String(b['updated_at'] ?? ''))
        if (at !== bt) return bt - at
        return String(a['id']).localeCompare(String(b['id']))
      })
      return json(200, {
        data: { appointments: this.connection('appointments', rows, first, variables['after']) },
      })
    }

    return json(200, { errors: [{ message: 'unknown operation' }] })
  }
}
