import {
  buildEnvelope,
  ConnectorError,
  defineConnector,
  normalizeCurrency,
  presentFieldsOf,
  readNumber,
  readString,
  sha256,
  stableStringify,
  toMinorUnits,
  type ConnectorContext,
  type ConnectorDefinition,
  type EntityRef,
  type NormalizedEnvelope,
  type RawConnectorEvent,
  type SyncBatch,
} from '@aera/connector-sdk'
import { defineCapabilities, type CanonicalType } from '@aera/domain'
import { connectorErrorFromHttp, httpStatusError, type RestTransport } from './connector'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy } from './egress'
import { safeGetJson, type JsonResponse, type SafeRequest } from './http'

export const FHIR_R4_CONNECTOR_KEY = 'fhir-r4'
export const FHIR_R4_CONNECTOR_VERSION = '1.0.0'

export const FHIR_R4_RESOURCE_TYPES = [
  'Patient',
  'Practitioner',
  'Location',
  'Appointment',
  'Encounter',
  'HealthcareService',
  'Invoice',
  'PaymentNotice',
  'Schedule',
] as const
export type FhirR4ResourceType = (typeof FHIR_R4_RESOURCE_TYPES)[number]

export type FhirR4Config = {
  baseUrl: string
  auth: 'none' | 'bearer'
  resources: FhirR4ResourceType[]
  pageSize: number
}

export type FhirR4Options = {
  config: FhirR4Config
  policy?: EgressPolicy
  transport?: RestTransport
  /** Contract-test seam; production keeps work bounded at ten FHIR pages per batch. */
  maxPagesPerBatch?: number
}

const RESOURCE_SET = new Set<string>(FHIR_R4_RESOURCE_TYPES)
const PAGE_SIZE = { min: 1, max: 200, default: 100 }
const MAX_PAGES_PER_BATCH = 10
const MAX_WATERMARK_IDS = 200

const FHIR_ELEMENTS: Record<FhirR4ResourceType, string> = {
  Patient: 'id,meta',
  Practitioner: 'id,meta',
  Location: 'id,meta,name',
  Appointment: 'id,meta,status,start,participant',
  Encounter: 'id,meta,status,appointment',
  HealthcareService: 'id,meta,name',
  Invoice: 'id,meta,status,totalGross',
  PaymentNotice: 'id,meta,status,paymentDate,amount',
  Schedule: 'id,meta,active,actor',
}

const CANONICAL_FOR_FHIR: Partial<Record<FhirR4ResourceType, CanonicalType>> = {
  Patient: 'customer',
  Practitioner: 'staff_member',
  Location: 'location',
  Appointment: 'booking',
  HealthcareService: 'product_or_service',
  PaymentNotice: 'payment',
}

type Watermark = { at: string; ids: string[] }
type ScanState = {
  v: 1
  mode: 'incremental' | 'full'
  r: number
  nextUrl: string | null
  hw: Record<string, Watermark>
  pending: Record<string, Watermark>
}

const freshState = (mode: ScanState['mode'], hw: Record<string, Watermark> = {}): ScanState => ({
  v: 1,
  mode,
  r: 0,
  nextUrl: null,
  hw,
  pending: {},
})

function decodeCursor(cursor: string | null, mode: ScanState['mode']): ScanState {
  if (!cursor) return freshState(mode)
  try {
    const parsed = JSON.parse(cursor) as ScanState
    if (parsed?.v !== 1 || typeof parsed.r !== 'number' || !parsed.hw || !parsed.pending)
      throw new Error('invalid')
    if (parsed.r >= 0 && parsed.mode === mode) {
      if (parsed.r >= FHIR_R4_RESOURCE_TYPES.length)
        return freshState(mode, mode === 'incremental' ? parsed.hw : {})
      return parsed
    }
  } catch {
    // handled below
  }
  throw new ConnectorError('SYNC_CURSOR_INVALID', 'FHIR sync cursor could not be decoded')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validIso(value: unknown): string | undefined {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return undefined
  return new Date(value).toISOString()
}

function referenceId(value: unknown, expected: string): string | undefined {
  if (typeof value !== 'string') return undefined
  const match = new RegExp(`^${expected}/([^/?#]+)$`).exec(value)
  return match?.[1]
}

function participantReference(
  resource: Record<string, unknown>,
  expected: 'Patient' | 'Practitioner' | 'Location',
): string | undefined {
  const participants = resource['participant']
  if (!Array.isArray(participants)) return undefined
  for (const item of participants) {
    if (!isRecord(item) || !isRecord(item['actor'])) continue
    const id = referenceId(item['actor']['reference'], expected)
    if (id) return id
  }
  return undefined
}

function metadata(resource: Record<string, unknown>) {
  const meta = isRecord(resource['meta']) ? resource['meta'] : undefined
  return {
    versionId: typeof meta?.['versionId'] === 'string' ? meta['versionId'] : undefined,
    lastUpdated: validIso(meta?.['lastUpdated']),
  }
}

function minimizedEvent(
  resourceType: FhirR4ResourceType,
  resource: Record<string, unknown>,
  ctx: ConnectorContext,
): RawConnectorEvent | null {
  const id = typeof resource['id'] === 'string' && resource['id'].length > 0 ? resource['id'] : undefined
  if (!id) return null
  const meta = metadata(resource)
  const base: Record<string, unknown> = {
    id,
    ...(meta.lastUpdated ? { updated_at: meta.lastUpdated } : {}),
  }

  let payload: Record<string, unknown> = base
  let occurredAt = meta.lastUpdated ?? ctx.historyFrom

  switch (resourceType) {
    case 'Patient':
    case 'Practitioner':
      break
    case 'Location': {
      const label = typeof resource['name'] === 'string' ? resource['name'].slice(0, 160) : undefined
      payload = { ...base, ...(label ? { label } : {}) }
      break
    }
    case 'HealthcareService': {
      const label = typeof resource['name'] === 'string' ? resource['name'].slice(0, 160) : undefined
      payload = { ...base, ...(label ? { label } : {}) }
      break
    }
    case 'Appointment': {
      const status = typeof resource['status'] === 'string' ? resource['status'] : undefined
      const start = validIso(resource['start'])
      const patientId = participantReference(resource, 'Patient')
      const practitionerId = participantReference(resource, 'Practitioner')
      const locationId = participantReference(resource, 'Location')
      payload = {
        ...base,
        ...(status ? { status } : {}),
        ...(patientId ? { patient_id: patientId } : {}),
        ...(practitionerId ? { practitioner_id: practitionerId } : {}),
        ...(locationId ? { location_id: locationId } : {}),
      }
      occurredAt = start ?? occurredAt
      break
    }
    case 'Encounter': {
      const status = typeof resource['status'] === 'string' ? resource['status'] : undefined
      const appointment = isRecord(resource['appointment']) ? resource['appointment'] : undefined
      const appointmentId = referenceId(appointment?.['reference'], 'Appointment')
      payload = {
        ...base,
        ...(status ? { status } : {}),
        ...(appointmentId ? { appointment_id: appointmentId } : {}),
      }
      break
    }
    case 'Invoice': {
      const status = typeof resource['status'] === 'string' ? resource['status'] : undefined
      const total = isRecord(resource['totalGross']) ? resource['totalGross'] : undefined
      const currency = normalizeCurrency(total?.['currency'])
      const amountMinor = currency ? toMinorUnits(total?.['value'], 'major', currency) : undefined
      payload = {
        ...base,
        ...(status ? { status } : {}),
        ...(amountMinor !== undefined && currency ? { total_minor: amountMinor, currency } : {}),
      }
      break
    }
    case 'PaymentNotice': {
      const status = typeof resource['status'] === 'string' ? resource['status'] : undefined
      const amount = isRecord(resource['amount']) ? resource['amount'] : undefined
      const currency = normalizeCurrency(amount?.['currency'])
      const amountMinor = currency ? toMinorUnits(amount?.['value'], 'major', currency) : undefined
      const paymentDate = validIso(resource['paymentDate'])
      payload = {
        ...base,
        ...(status ? { status } : {}),
        ...(amountMinor !== undefined && currency ? { amount_minor: amountMinor, currency } : {}),
        confirmed: false,
      }
      occurredAt = paymentDate ?? occurredAt
      break
    }
    case 'Schedule':
      payload = {
        ...base,
        ...(typeof resource['active'] === 'boolean' ? { active: resource['active'] } : {}),
      }
      break
  }

  return {
    providerEntityType: resourceType,
    providerEntityId: id,
    eventType: meta.versionId === '1' ? 'created' : 'updated',
    occurredAt,
    providerVersion: meta.lastUpdated ?? `sha256:${sha256(stableStringify(payload))}`,
    payload,
  }
}

function bundleResources(body: unknown, expected: FhirR4ResourceType): Record<string, unknown>[] {
  if (!isRecord(body) || body['resourceType'] !== 'Bundle' || !Array.isArray(body['entry'])) {
    if (isRecord(body) && body['resourceType'] === 'Bundle' && body['entry'] === undefined) return []
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'FHIR search did not return a Bundle')
  }
  return body['entry'].flatMap((entry) => {
    if (!isRecord(entry) || !isRecord(entry['resource'])) return []
    return entry['resource']['resourceType'] === expected ? [entry['resource']] : []
  })
}

function nextBundleUrl(body: unknown, base: URL): string | null {
  if (!isRecord(body) || !Array.isArray(body['link'])) return null
  for (const raw of body['link']) {
    if (!isRecord(raw) || raw['relation'] !== 'next' || typeof raw['url'] !== 'string') continue
    const next = new URL(raw['url'], base)
    if (next.origin !== base.origin)
      throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'FHIR next page changed origin')
    return next.toString()
  }
  return null
}

function selectedCapabilities(resources: readonly FhirR4ResourceType[]) {
  const has = (name: FhirR4ResourceType) => resources.includes(name)
  return defineCapabilities({
    patients: has('Patient'),
    practitioners: has('Practitioner'),
    locations: has('Location'),
    appointments: has('Appointment'),
    encounters: has('Encounter'),
    services: has('HealthcareService'),
    invoices: has('Invoice'),
    payments: has('PaymentNotice'),
    schedules: has('Schedule'),
    fhir: true,
    polling: true,
    historicalSync: true,
    incrementalSync: true,
    customStatuses: has('Appointment'),
    verifiedRevenue: false,
  })
}

export function parseFhirR4Config(input: Readonly<Record<string, unknown>>):
  | { ok: true; value: FhirR4Config }
  | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {}
  let baseUrl = ''
  if (typeof input['baseUrl'] !== 'string') errors['baseUrl'] = 'REQUIRED'
  else {
    try {
      const url = new URL(input['baseUrl'])
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
        errors['baseUrl'] = 'INVALID'
      else {
        url.pathname = url.pathname.replace(/\/+$/, '')
        baseUrl = url.toString().replace(/\/$/, '')
      }
    } catch {
      errors['baseUrl'] = 'INVALID'
    }
  }

  const auth = input['auth'] === 'none' || input['auth'] === 'bearer' ? input['auth'] : undefined
  if (!auth) errors['auth'] = 'INVALID'

  const rawResources = Array.isArray(input['resources']) ? input['resources'] : FHIR_R4_RESOURCE_TYPES
  const resources = rawResources.filter(
    (value): value is FhirR4ResourceType => typeof value === 'string' && RESOURCE_SET.has(value),
  )
  if (resources.length === 0 || resources.length !== rawResources.length || new Set(resources).size !== resources.length)
    errors['resources'] = 'INVALID'

  const rawPageSize = input['pageSize'] ?? PAGE_SIZE.default
  const pageSize =
    typeof rawPageSize === 'number' &&
    Number.isInteger(rawPageSize) &&
    rawPageSize >= PAGE_SIZE.min &&
    rawPageSize <= PAGE_SIZE.max
      ? rawPageSize
      : undefined
  if (!pageSize) errors['pageSize'] = 'INVALID'

  return Object.keys(errors).length
    ? { ok: false, errors }
    : { ok: true, value: { baseUrl, auth: auth!, resources, pageSize: pageSize! } }
}

function capabilityResourceTypes(body: unknown): Set<string> {
  if (!isRecord(body) || body['resourceType'] !== 'CapabilityStatement')
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'FHIR metadata is not a CapabilityStatement')
  const rest = Array.isArray(body['rest']) ? body['rest'] : []
  const types = new Set<string>()
  for (const section of rest) {
    if (!isRecord(section) || !Array.isArray(section['resource'])) continue
    for (const resource of section['resource'])
      if (isRecord(resource) && typeof resource['type'] === 'string') types.add(resource['type'])
  }
  return types
}

export function createFhirR4Connector(options: FhirR4Options): ConnectorDefinition {
  const { config } = options
  const base = new URL(`${config.baseUrl}/`)
  const policy = options.policy ?? DEFAULT_EGRESS_POLICY
  const transport = options.transport
  const maxPages = Math.min(20, Math.max(1, options.maxPagesPerBatch ?? MAX_PAGES_PER_BATCH))
  const capabilities = selectedCapabilities(config.resources)
  const emits = [...new Set(config.resources.map((r) => CANONICAL_FOR_FHIR[r]).filter(Boolean))] as CanonicalType[]

  const headers = (ctx: ConnectorContext) => {
    const common = { Accept: 'application/fhir+json' }
    if (config.auth === 'none') return common
    const token = ctx.credentials['accessToken']?.trim()
    if (!token) throw new ConnectorError('AUTH_INVALID', 'FHIR bearer token is missing')
    return { ...common, Authorization: `Bearer ${token}` }
  }

  const request = async (ctx: ConnectorContext, url: URL): Promise<JsonResponse> => {
    const input: SafeRequest = {
      url,
      headers: headers(ctx),
      policy,
      timeoutMs: 20_000,
    }
    try {
      const response = transport ? await transport(input) : await safeGetJson(input)
      if (response.status < 200 || response.status >= 300) throw httpStatusError(response)
      return response
    } catch (error) {
      throw connectorErrorFromHttp(error)
    }
  }

  const firstPageUrl = (resource: FhirR4ResourceType, since: string) => {
    const url = new URL(resource, base)
    url.searchParams.set('_count', String(config.pageSize))
    url.searchParams.set('_lastUpdated', `ge${since}`)
    url.searchParams.set('_elements', FHIR_ELEMENTS[resource])
    return url
  }

  async function scan(ctx: ConnectorContext, cursor: string | null, mode: ScanState['mode']): Promise<SyncBatch> {
    const state = decodeCursor(cursor, mode)
    const events: RawConnectorEvent[] = []
    const warnings: string[] = []

    for (let pages = 0; pages < maxPages && state.r < config.resources.length; pages += 1) {
      const resourceType = config.resources[state.r]!
      const watermark = mode === 'incremental' ? state.hw[resourceType] : undefined
      const since = watermark?.at ?? ctx.historyFrom
      const url = state.nextUrl ? new URL(state.nextUrl) : firstPageUrl(resourceType, since)
      if (url.origin !== base.origin)
        throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'FHIR cursor changed origin')
      const response = await request(ctx, url)
      const rows = bundleResources(response.body, resourceType)

      for (const row of rows) {
        const event = minimizedEvent(resourceType, row, ctx)
        if (!event) {
          warnings.push(`fhir_missing_id:${resourceType}`)
          continue
        }
        const updatedAt = validIso(event.payload['updated_at'])
        if (watermark && updatedAt) {
          if (updatedAt < watermark.at) continue
          if (updatedAt === watermark.at && watermark.ids.includes(event.providerEntityId)) continue
        }
        events.push(event)
        if (updatedAt) {
          const seen = state.pending[resourceType] ?? state.hw[resourceType]
          if (!seen || updatedAt > seen.at)
            state.pending[resourceType] = { at: updatedAt, ids: [event.providerEntityId] }
          else if (updatedAt === seen.at && seen.ids.length < MAX_WATERMARK_IDS)
            state.pending[resourceType] = {
              at: updatedAt,
              ids: [...new Set([...seen.ids, event.providerEntityId])].slice(0, MAX_WATERMARK_IDS),
            }
        }
      }

      const next = nextBundleUrl(response.body, base)
      if (next) {
        state.nextUrl = next
        return {
          events,
          nextCursor: JSON.stringify(state),
          hasMore: true,
          ...(warnings.length ? { warnings } : {}),
        }
      }

      if (state.pending[resourceType]) state.hw[resourceType] = state.pending[resourceType]!
      delete state.pending[resourceType]
      state.r += 1
      state.nextUrl = null
      if (events.length > 0 && state.r < config.resources.length)
        return {
          events,
          nextCursor: JSON.stringify(state),
          hasMore: true,
          ...(warnings.length ? { warnings } : {}),
        }
    }

    return {
      events,
      nextCursor: JSON.stringify(state),
      hasMore: state.r < config.resources.length,
      ...(warnings.length ? { warnings } : {}),
    }
  }

  const ref = (type: string, id: string | undefined): EntityRef | undefined =>
    id ? { providerEntityType: type, providerEntityId: id } : undefined

  return defineConnector({
    key: FHIR_R4_CONNECTOR_KEY,
    displayName: 'FHIR R4',
    version: FHIR_R4_CONNECTOR_VERSION,
    categories: ['healthcare'],
    emits,
    authStrategy:
      config.auth === 'bearer' ? { kind: 'static_token', fields: ['accessToken'] } : { kind: 'none' },
    capabilities,

    async testConnection(ctx) {
      try {
        const url = new URL('metadata', base)
        url.searchParams.set('_format', 'json')
        const response = await request(ctx, url)
        const body = response.body
        const supported = capabilityResourceTypes(body)
        const version = isRecord(body) && typeof body['fhirVersion'] === 'string' ? body['fhirVersion'] : ''
        if (!/^4\./.test(version))
          return { ok: false, code: 'VALIDATION_FAILED', message: `FHIR server version ${version || 'unknown'} is not R4-compatible` }
        const missing = config.resources.filter((resource) => !supported.has(resource))
        if (missing.length)
          return { ok: false, code: 'VALIDATION_FAILED', message: `FHIR server does not advertise: ${missing.join(', ')}` }
        return { ok: true, accountDescriptor: base.host, capabilities }
      } catch (error) {
        const e = error instanceof ConnectorError ? error : connectorErrorFromHttp(error)
        return { ok: false, code: e.code, message: e.message }
      }
    },

    async startInitialSync(ctx) {
      return { cursor: null, historyFrom: ctx.historyFrom, resources: [...config.resources] }
    },

    runIncrementalSync(ctx, cursor) {
      return scan(ctx, cursor, 'incremental')
    },

    reconcile(ctx, cursor) {
      return scan(ctx, cursor, 'full')
    },

    async getSchemaMetadata() {
      return {
        entities: config.resources.map((resource) => ({
          providerEntityType: resource,
          fields: FHIR_ELEMENTS[resource].split(',').map((name) => ({ name, type: 'FHIR R4' })),
          ...(resource === 'Appointment'
            ? { statuses: ['proposed', 'pending', 'booked', 'arrived', 'fulfilled', 'cancelled', 'noshow', 'entered-in-error', 'checked-in', 'waitlist'] }
            : {}),
        })),
      }
    },

    async normalize({ envelope, payload }): Promise<NormalizedEnvelope[]> {
      const presentFields = presentFieldsOf(payload)
      const resource = envelope.providerEntityType as FhirR4ResourceType
      switch (resource) {
        case 'Patient':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'customer',
              attributes: { displayLabel: `FHIR Patient #${envelope.providerEntityId}` },
              presentFields,
            }),
          ]
        case 'Practitioner':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'staff_member',
              attributes: { displayLabel: `FHIR Practitioner #${envelope.providerEntityId}` },
              presentFields,
            }),
          ]
        case 'Location':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'location',
              attributes: { displayLabel: readString(payload, 'label') ?? `FHIR Location #${envelope.providerEntityId}` },
              presentFields,
            }),
          ]
        case 'HealthcareService':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'product_or_service',
              attributes: { displayLabel: readString(payload, 'label') ?? `FHIR Service #${envelope.providerEntityId}` },
              presentFields,
            }),
          ]
        case 'Appointment': {
          const customer = ref('Patient', readString(payload, 'patient_id'))
          const staff = ref('Practitioner', readString(payload, 'practitioner_id'))
          const location = ref('Location', readString(payload, 'location_id'))
          return [
            buildEnvelope(envelope, {
              canonicalType: 'booking',
              attributes: {},
              nativeStatus: readString(payload, 'status') ?? '',
              relations: {
                ...(customer ? { customer } : {}),
                ...(staff ? { staff } : {}),
                ...(location ? { location } : {}),
              },
              presentFields,
            }),
          ]
        }
        case 'PaymentNotice': {
          const amountMinor = readNumber(payload, 'amount_minor')
          const currency = normalizeCurrency(payload['currency'])
          if (amountMinor === undefined || !currency)
            throw new ConnectorError('MAPPING_INVALID', 'FHIR PaymentNotice has no usable amount')
          return [
            buildEnvelope(envelope, {
              canonicalType: 'payment',
              attributes: {
                direction: 'incoming',
                amount: { amountMinor: Math.abs(Math.trunc(amountMinor)), currency },
                confirmed: false,
              },
              operation: envelope.eventType === 'deleted' ? 'deleted' : 'payment_recorded',
              presentFields,
            }),
          ]
        }
        case 'Encounter':
        case 'Invoice':
        case 'Schedule':
          // Deliberately retained only as minimized raw operational evidence in v1. There is no
          // semantically safe existing canonical type for these resources (ADR-019).
          return []
      }
    },
  })
}

export function createFhirR4ConnectorFromConfig(
  stored: Readonly<Record<string, unknown>>,
  transport?: RestTransport,
  policy?: EgressPolicy,
): ConnectorDefinition {
  const parsed = parseFhirR4Config(stored)
  if (!parsed.ok)
    throw new ConnectorError('VALIDATION_FAILED', 'Stored FHIR R4 configuration is invalid')
  return createFhirR4Connector({
    config: parsed.value,
    ...(transport ? { transport } : {}),
    ...(policy ? { policy } : {}),
  })
}
