import { RestHttpError, type JsonResponse, type SafeRequest } from './http'
import type { DrChronoTransport } from './drchrono'

export type FakeDrChronoResource = 'doctors' | 'offices' | 'appointment_profiles' | 'appointments'
export type FakeDrChronoRow = Record<string, unknown>

const START = Date.parse('2026-01-01T00:00:00.000Z')
const RESOURCES: FakeDrChronoResource[] = [
  'doctors',
  'offices',
  'appointment_profiles',
  'appointments',
]

function header(request: SafeRequest, name: string): string {
  const wanted = name.toLowerCase()
  return Object.entries(request.headers).find(([key]) => key.toLowerCase() === wanted)?.[1] ?? ''
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): JsonResponse {
  const text = JSON.stringify(body)
  return { status, headers, body, bytes: text.length, durationMs: 1 }
}

function resourceFor(pathname: string): FakeDrChronoResource | null {
  if (pathname === '/api/doctors') return 'doctors'
  if (pathname === '/api/offices') return 'offices'
  if (pathname === '/api/appointment_profiles') return 'appointment_profiles'
  if (pathname === '/api/appointments') return 'appointments'
  return null
}

export class FakeDrChrono {
  readonly rows = new Map<FakeDrChronoResource, FakeDrChronoRow[]>(
    RESOURCES.map((resource) => [resource, []]),
  )
  readonly requests: SafeRequest[] = []
  private clock = START
  private sequence = 0
  private failure: 'rate' | 'network' | null = null
  private poisonedNext: string | null = null
  accessToken = 'valid-access'
  refreshToken = 'valid-refresh'

  tick(): string {
    this.clock += 1_000
    return new Date(this.clock).toISOString()
  }

  add(resource: FakeDrChronoResource, extra: Record<string, unknown> = {}): FakeDrChronoRow {
    const sequence = ++this.sequence
    const updatedAt = this.tick()
    const row: FakeDrChronoRow =
      resource === 'doctors'
        ? {
            id: sequence,
            first_name: 'Doctor',
            last_name: String(sequence),
            specialty: 'General Practice',
            ...extra,
          }
        : resource === 'offices'
          ? {
              id: sequence,
              name: `Office ${sequence}`,
              doctor: 1,
              archived: false,
              ...extra,
            }
          : resource === 'appointment_profiles'
            ? {
                id: sequence,
                name: `Visit ${sequence}`,
                duration: 30,
                archived: false,
                ...extra,
              }
            : {
                id: sequence,
                patient: 10_000 + sequence,
                doctor: 1,
                office: 1,
                profile: 1,
                scheduled_time: '2026-02-01T10:00:00.000Z',
                duration: 30,
                status: 'Scheduled',
                created_at: updatedAt,
                updated_at: updatedAt,
                deleted_flag: false,
                ...extra,
              }
    this.rows.get(resource)!.push(row)
    return row
  }

  update(row: FakeDrChronoRow, extra: Record<string, unknown> = {}): FakeDrChronoRow {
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

  poisonNext(url: string) {
    this.poisonedNext = url
  }

  transport: DrChronoTransport = async (request) => {
    this.requests.push(request)
    if (this.failure === 'network') {
      this.failure = null
      throw new RestHttpError('NETWORK')
    }
    if (this.failure === 'rate') {
      this.failure = null
      return json(429, { detail: 'rate limited' }, { 'retry-after': '7' })
    }

    if (request.url.pathname === '/o/token/' && request.method === 'POST') {
      const params = new URLSearchParams(request.body ?? '')
      if (
        params.get('grant_type') !== 'refresh_token' ||
        params.get('refresh_token') !== this.refreshToken ||
        !params.get('client_id') ||
        !params.get('client_secret')
      )
        return json(400, { error: 'invalid_grant' })
      this.accessToken = `refreshed-${this.tick()}`
      this.refreshToken = `refresh-${this.tick()}`
      return json(200, {
        access_token: this.accessToken,
        refresh_token: this.refreshToken,
        token_type: 'Bearer',
        expires_in: 172800,
      })
    }

    if (request.url.origin !== 'https://app.drchrono.com') return json(404, { detail: 'not found' })
    const authorization = header(request, 'Authorization')
    if (authorization === 'Bearer expired-access')
      return json(401, { detail: 'expired' }, { 'www-authenticate': 'Bearer error="invalid_token", error_description="expired"' })
    if (authorization === 'Bearer revoked-access')
      return json(401, { detail: 'revoked' }, { 'www-authenticate': 'Bearer error="invalid_token", error_description="revoked"' })
    if (authorization !== `Bearer ${this.accessToken}`) return json(401, { detail: 'unauthorized' })
    const resource = resourceFor(request.url.pathname)
    if (!resource) return json(404, { detail: 'not found' })

    let rows = [...this.rows.get(resource)!]
    if (resource === 'appointments') {
      const since = request.url.searchParams.get('since')
      if (since) {
        const floor = Date.parse(since)
        rows = rows.filter((row) => Date.parse(String(row['updated_at'] ?? '')) >= floor)
      }
      rows.sort((a, b) => {
        const at = Date.parse(String(a['updated_at'] ?? ''))
        const bt = Date.parse(String(b['updated_at'] ?? ''))
        if (at !== bt) return at - bt
        return String(a['id']).localeCompare(String(b['id']))
      })
    }

    const pageSize = Math.max(1, Math.min(200, Number(request.url.searchParams.get('page_size') ?? '100')))
    const cursor = Math.max(0, Number(request.url.searchParams.get('cursor') ?? '0'))
    const page = rows.slice(cursor, cursor + pageSize)
    const nextIndex = cursor + page.length
    let next: string | null = null
    if (nextIndex < rows.length) {
      if (this.poisonedNext) {
        next = this.poisonedNext
        this.poisonedNext = null
      } else {
        const url = new URL(request.url)
        url.searchParams.set('cursor', String(nextIndex))
        next = url.toString()
      }
    }
    return json(200, { data: page, next, previous: null })
  }
}
