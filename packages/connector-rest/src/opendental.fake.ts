import { RestHttpError, type JsonResponse, type SafeRequest } from './http'
import type { OpenDentalTransport } from './opendental'

export type FakeOpenDentalResource = 'providers' | 'clinics' | 'appointmenttypes' | 'appointments'
export type FakeOpenDentalRow = Record<string, unknown>

const START = Date.parse('2026-01-01T00:00:00.000Z')
const RESOURCES: FakeOpenDentalResource[] = [
  'providers',
  'clinics',
  'appointmenttypes',
  'appointments',
]
const ID_KEY: Record<FakeOpenDentalResource, string> = {
  providers: 'ProvNum',
  clinics: 'ClinicNum',
  appointmenttypes: 'AppointmentTypeNum',
  appointments: 'AptNum',
}

export class FakeOpenDental {
  readonly rows = new Map<FakeOpenDentalResource, FakeOpenDentalRow[]>(
    RESOURCES.map((resource) => [resource, []]),
  )
  readonly requests: SafeRequest[] = []
  private clock = START
  private sequence = 0
  private failure: 'rate' | 'network' | null = null

  nowLocal(): string {
    return new Date(this.clock).toISOString().slice(0, 19).replace('T', ' ')
  }

  tick(): string {
    this.clock += 1_000
    return this.nowLocal()
  }

  add(resource: FakeOpenDentalResource, extra: Record<string, unknown> = {}): FakeOpenDentalRow {
    const id = ++this.sequence
    const row: FakeOpenDentalRow = {
      [ID_KEY[resource]]: id,
      ...((resource === 'providers' || resource === 'appointments')
        ? { DateTStamp: this.tick() }
        : {}),
      ...(resource === 'providers' ? { Abbr: `P${id}`, ProvStatus: 'Active' } : {}),
      ...(resource === 'clinics' ? { Description: `Clinic ${id}`, IsHidden: 'false' } : {}),
      ...(resource === 'appointmenttypes'
        ? { AppointmentTypeName: `Type ${id}`, IsHidden: 'false' }
        : {}),
      ...(resource === 'appointments'
        ? {
            PatNum: 10_000 + id,
            ProvNum: 1,
            ClinicNum: 2,
            AppointmentTypeNum: 3,
            AptStatus: 'Scheduled',
            AptDateTime: '2026-02-01 10:00:00',
          }
        : {}),
      ...extra,
    }
    this.rows.get(resource)!.push(row)
    return row
  }

  update(row: FakeOpenDentalRow, extra: Record<string, unknown> = {}): FakeOpenDentalRow {
    row['DateTStamp'] = this.tick()
    Object.assign(row, extra)
    return row
  }

  injectRateLimit() {
    this.failure = 'rate'
  }

  injectTransientFailure() {
    this.failure = 'network'
  }

  private credentials(request: SafeRequest): { developer: string; customer: string } {
    const raw = request.headers['Authorization'] ?? request.headers['authorization'] ?? ''
    if (!raw.startsWith('ODFHIR ')) return { developer: '', customer: '' }
    const [developer = '', customer = ''] = raw.slice('ODFHIR '.length).split('/')
    return { developer, customer }
  }

  transport: OpenDentalTransport = async (request) => {
    this.requests.push(request)
    if (this.failure === 'network') {
      this.failure = null
      throw new RestHttpError('NETWORK')
    }

    const { developer, customer } = this.credentials(request)
    const joined = `${developer}/${customer}`
    const authError = joined.includes('expired')
      ? 'expired'
      : joined.includes('revoked')
        ? 'revoked'
        : joined.includes('scope')
          ? 'permission missing'
          : developer.startsWith('valid-') && customer.startsWith('valid-')
            ? null
            : 'invalid credentials'
    if (authError)
      return {
        status: 401,
        headers: {},
        body: authError,
        bytes: authError.length,
        durationMs: 1,
      }

    if (this.failure === 'rate') {
      this.failure = null
      return {
        status: 429,
        headers: { 'retry-after': '7' },
        body: 'Too many requests',
        bytes: 17,
        durationMs: 1,
      }
    }

    if (request.url.origin !== 'https://api.opendental.com')
      return { status: 404, headers: {}, body: 'Not found', bytes: 9, durationMs: 1 }
    const resource = RESOURCES.find(
      (candidate) => request.url.pathname === `/api/v1/${candidate}`,
    )
    if (!resource) return { status: 404, headers: {}, body: 'Not found', bytes: 9, durationMs: 1 }

    const offset = Number(request.url.searchParams.get('Offset') ?? '0')
    const limit = Number(request.url.searchParams.get('Limit') ?? '100')
    const dateTStamp = request.url.searchParams.get('DateTStamp')
    const dateStart = request.url.searchParams.get('dateStart')
    let rows = [...this.rows.get(resource)!]
    if (dateTStamp && (resource === 'providers' || resource === 'appointments'))
      rows = rows.filter((row) => String(row['DateTStamp'] ?? '') > dateTStamp)
    if (dateStart && resource === 'appointments')
      rows = rows.filter((row) => String(row['AptDateTime'] ?? '').slice(0, 10) >= dateStart)
    rows.sort((a, b) => {
      const aStamp = String(a['DateTStamp'] ?? '')
      const bStamp = String(b['DateTStamp'] ?? '')
      if (aStamp !== bStamp) return aStamp.localeCompare(bStamp)
      return String(a[ID_KEY[resource]]).localeCompare(String(b[ID_KEY[resource]]))
    })
    const serverDateTime = this.nowLocal()
    const listed = rows.slice(offset, offset + limit).map((row) => ({
      ...row,
      ...(resource === 'providers' || resource === 'appointments' ? { serverDateTime } : {}),
    }))
    return this.ok(listed)
  }

  private ok(body: unknown): JsonResponse {
    return {
      status: 200,
      headers: {},
      body,
      bytes: JSON.stringify(body).length,
      durationMs: 1,
    }
  }
}
