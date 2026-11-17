import type { Localized, Preset } from './types'

/**
 * AERA Smart Connect provider manifest (Smart Connect ТЗ v1.0, sections 05 and 08).
 *
 * One server-trusted record per catalog system: which official access methods exist, how far
 * the AERA provider app has come through the provider's registration, and what the requested
 * access allows. The connect planner below picks the simplest official method that is ready
 * now, deterministically from these records — never by guessing from a name or a page.
 *
 * A client id in runtime configuration is not an approved app (ТЗ 1.5, 15.2): the one-click
 * path needs both a configured client and a registration phase that allows production use.
 */

export const MANIFEST_VERSION = '2026-11-07.3'

/** Official access methods (ТЗ 05.1). Only those AERA implements today are listed. */
export const AUTH_METHODS = [
  'oauth',
  'provider_install',
  'account_login',
  'api_key',
  'webhook',
  'integrator',
  'unsupported',
] as const
export type AuthMethod = (typeof AUTH_METHODS)[number]

/** Provider app registration lifecycle (ТЗ 08.1), not the state of a customer connection. */
export const REGISTRATION_PHASES = [
  'NOT_INVENTORIED',
  'AUTH_METHOD_RESEARCHED',
  'OFFICIAL_CONTRACT_VERIFIED',
  'APP_REGISTRATION_REQUIRED',
  'APP_DRAFT_CREATED',
  'APP_SUBMITTED',
  'REVIEW_PENDING',
  'APP_APPROVED',
  'SECRET_HANDOFF_READY',
  'STAGING_READY',
  'STAGING_ACCEPTED',
  'PRODUCTION_READY',
  'PRODUCTION_ACCEPTED',
  'SUSPENDED_BY_PROVIDER',
  'DEPRECATED',
  'BLOCKED_LEGAL_OR_SECURITY',
  'UNSUPPORTED',
] as const
export type RegistrationPhase = (typeof REGISTRATION_PHASES)[number]

/** Phases in which a configured OAuth client may be offered to every customer. */
const LIVE_PHASES: ReadonlySet<RegistrationPhase> = new Set([
  'PRODUCTION_READY',
  'PRODUCTION_ACCEPTED',
])

export type DataClass = 'business' | 'personal' | 'financial' | 'health'

/**
 * Reviewed registration status of AERA's own provider apps. Source: Obsidian «2026-11-05 —
 * OAuth registration execution registry» (checked 06.11.2026). Change only with evidence;
 * providers absent here are `APP_REGISTRATION_REQUIRED` when they have an OAuth path.
 */
export const PROVIDER_REGISTRATION: Readonly<
  Record<string, { phase: RegistrationPhase; checkedAt: string; blocker?: string }>
> = {
  // Client configured on production Core 7923b4d; live customer consent not yet accepted.
  amocrm: { phase: 'PRODUCTION_READY', checkedAt: '2026-11-05' },
  // Configured on production; earlier live success, fresh acceptance pending.
  'google-analytics': {
    phase: 'PRODUCTION_READY',
    checkedAt: '2026-11-05',
    blocker: 'Google Cloud console unavailable for re-check',
  },
  // SQNS documents the clinic-issued API Key prerequisite and Swagger Auth token.
  // Its account identity and real read-only API contract have NOT passed tenant QA.
  sqns: {
    phase: 'AUTH_METHOD_RESEARCHED',
    checkedAt: '2026-11-17',
    blocker: 'Clinic API activation, provider-attested identity, token lifetime and live first read unverified',
  },
  // SQNS publishes the API activation flow, not an accepted per-clinic account
  // identity, token lifetime or response-schema contract. A manual client token
  // can be attempted, but cannot imply a provider-accepted AERA integration.
  sqns: {
    phase: 'AUTH_METHOD_RESEARCHED',
    checkedAt: '2026-11-17',
    blocker: 'Client API activation and read-only provider first read not accepted; no verified clinic identity',
  },
  // The store's own approval screen issues the key; no central app.
  woocommerce: { phase: 'PRODUCTION_READY', checkedAt: '2026-11-05' },
  ecwid: { phase: 'REVIEW_PENDING', checkedAt: '2026-11-05' },
  planfix: {
    phase: 'APP_REGISTRATION_REQUIRED',
    checkedAt: '2026-11-10',
    blocker:
      'Owner test OAuth form prepared, no client issued; public partner app and live first read pending',
  },
  intercom: {
    phase: 'APP_DRAFT_CREATED',
    checkedAt: '2026-11-10',
    blocker: 'Owner-reported read-only DEV app; public review, credentials, first consent and read not yet accepted',
  },
  bitrix24: {
    phase: 'APP_DRAFT_CREATED',
    checkedAt: '2026-11-12',
    blocker: 'Vendor test credentials staged; install callback, tenant binding and first read not accepted',
  },
  // Owner-created Yandex OAuth clients were provisioned through protected SSH on 07.11,
  // and all six config values are present in live Core API + worker. Offering consent
  // is production-ready; a real grant, Metrica counter read and Direct API approval
  // remain separate acceptance gates (neither is marked PRODUCTION_ACCEPTED).
  yandex_metrica: { phase: 'PRODUCTION_READY', checkedAt: '2026-11-07' },
  'yandex-direct': {
    phase: 'PRODUCTION_READY',
    checkedAt: '2026-11-07',
    blocker: 'Direct API approval and first authenticated report have not been verified',
  },
  'google-ads': {
    phase: 'APP_REGISTRATION_REQUIRED',
    checkedAt: '2026-11-05',
    blocker: 'Google Cloud console unavailable; developer token review not started',
  },
  hubspot: {
    phase: 'APP_REGISTRATION_REQUIRED',
    checkedAt: '2026-11-05',
    blocker: 'HubSpot requires a Projects-based app',
  },
  pipedrive: {
    phase: 'APP_REGISTRATION_REQUIRED',
    checkedAt: '2026-11-05',
    blocker: 'Pipedrive developer sign-in fails (bad_request)',
  },
  // The owner confirmed that both applications are permitted, and on 07.11 the dedicated
  // production VPS confirmed all six protected client/secret/redirect values (mode 0600).
  // PRODUCTION_READY permits the first real OAuth consent; it is NOT PRODUCTION_ACCEPTED.
  // Merchant/base grants, authorized read, refresh and revoke still need live acceptance.
  shopify: { phase: 'PRODUCTION_READY', checkedAt: '2026-11-07' },
  airtable: { phase: 'PRODUCTION_READY', checkedAt: '2026-11-07' },
  yandex_market: { phase: 'UNSUPPORTED', checkedAt: '2026-11-05' },
}

/**
 * Providers whose requested OAuth access also allows writing to the customer's system. The owner
 * chose (05.11.2026) to request write access in the connect consent where the provider offers
 * it; the consent summary must say so, and AERA's own write actions stay behind their review.
 */
const WRITE_CAPABLE_GRANTS: ReadonlySet<string> = new Set([
  'amocrm',
  'kommo',
  'bitrix24',
  'keap',
  'yandex-direct',
])

/** Systems handled through the store's own install/approval screen instead of a central app. */
const PROVIDER_INSTALL: ReadonlySet<string> = new Set(['woocommerce'])

/** Systems with a native OAuth flow that lives outside the REST preset (`oauth` field). */
const NATIVE_OAUTH: ReadonlySet<string> = new Set(['amocrm', 'kommo'])

export type ProviderManifest = {
  providerId: string
  displayName: string
  category: Preset['category']
  region: Preset['region']
  manifestVersion: string
  /** Methods in order of preference: simplest for the customer first. */
  supportedAuth: readonly AuthMethod[]
  registration: RegistrationPhase
  registrationBlocker?: string
  registrationCheckedAt?: string
  /** Whether the access the customer grants lets AERA write to the system, not just read. */
  writeAccess: boolean
  dataClass: DataClass
  docsUrl: string
  /** Official page where the customer issues a key, if the provider documents one. */
  keyUrl?: string
  keySteps?: Localized
  reads: Localized
  notes?: Localized
}

function hasSecretField(preset: Preset): boolean {
  return preset.fields.some((field) => field.secret !== undefined)
}

/** Medical systems: patient data needs a separate privacy basis (ТЗ 20.3). */
const HEALTH_PROVIDERS: ReadonlySet<string> = new Set(['sqns', 'renovatio'])

function dataClassOf(preset: Preset): DataClass {
  if (HEALTH_PROVIDERS.has(preset.id)) return 'health'
  if (preset.category === 'payments' || preset.category === 'accounting') return 'financial'
  return 'business'
}

function supportedAuthOf(preset: Preset): AuthMethod[] {
  const methods: AuthMethod[] = []
  const delegated =
    NATIVE_OAUTH.has(preset.id) || (preset.method === 'api' && preset.oauth !== undefined)
  if (PROVIDER_INSTALL.has(preset.id)) methods.push('provider_install')
  else if (delegated) methods.push('oauth')
  if (preset.method === 'api' && preset.accountLogin) methods.push('account_login')
  if (preset.method === 'integrator') methods.push('integrator')
  else if (preset.method === 'native' && !hasSecretField(preset) && !delegated)
    methods.push('webhook')
  // Intercom prohibits asking third-party customers for a private developer access token.
  // Keep the historical manual-token preset readable, but do not offer it as public fallback
  // when this tenant's official OAuth integration is not approved yet.
  else if (hasSecretField(preset) && preset.id !== 'intercom') methods.push('api_key')
  if (methods.length === 0) methods.push('unsupported')
  return methods
}

function registrationOf(preset: Preset, methods: readonly AuthMethod[]): RegistrationPhase {
  const known = PROVIDER_REGISTRATION[preset.id]
  if (known) return known.phase
  if (methods.includes('oauth')) return 'APP_REGISTRATION_REQUIRED'
  // A preset is written against the provider's cited official documentation.
  return 'OFFICIAL_CONTRACT_VERIFIED'
}

export function providerManifest(preset: Preset): ProviderManifest {
  const supportedAuth = supportedAuthOf(preset)
  const known = PROVIDER_REGISTRATION[preset.id]
  return {
    providerId: preset.id,
    displayName: preset.name,
    category: preset.category,
    region: preset.region,
    manifestVersion: MANIFEST_VERSION,
    supportedAuth,
    registration: registrationOf(preset, supportedAuth),
    ...(known?.blocker ? { registrationBlocker: known.blocker } : {}),
    ...(known ? { registrationCheckedAt: known.checkedAt } : {}),
    writeAccess:
      WRITE_CAPABLE_GRANTS.has(preset.id) || (preset.method === 'api' && !!preset.accountLogin),
    dataClass: dataClassOf(preset),
    docsUrl: preset.docsUrl,
    ...(preset.keyUrl ? { keyUrl: preset.keyUrl } : {}),
    ...(preset.keySteps ? { keySteps: preset.keySteps } : {}),
    reads: preset.reads,
    ...(preset.notes ? { notes: preset.notes } : {}),
  }
}

/** Runtime facts the planner needs that only the server knows. */
export type PlannerRuntime = {
  /** A server-side OAuth client (or store-approval flow) is configured for this provider. */
  delegatedConfigured: boolean
}

export type ConnectAction =
  'connect' | 'install' | 'login' | 'api_key' | 'webhook' | 'integrator' | 'request'

export type ConnectPlan = {
  providerId: string
  /** What the main button does. */
  action: ConnectAction
  method: AuthMethod
  /** Other ways that work today, simplest first. */
  alternatives: Array<{ action: ConnectAction; method: AuthMethod }>
  /** Why the one-click path is not offered, when the provider has one. */
  delegatedUnavailable?:
    'APP_NOT_CONFIGURED' | 'APP_NOT_APPROVED' | 'UNSUPPORTED_PROVIDER' | 'SECURITY_BLOCKED'
  writeAccess: boolean
  manifestVersion: string
}

const ACTION: Record<AuthMethod, ConnectAction> = {
  oauth: 'connect',
  provider_install: 'install',
  account_login: 'login',
  api_key: 'api_key',
  webhook: 'webhook',
  integrator: 'integrator',
  unsupported: 'request',
}

/**
 * Deterministic choice of the simplest official way to connect (ТЗ 05.2). One-click consent wins
 * when the AERA app is live; otherwise the customer is sent straight to the provider's own key
 * page, a webhook or an integration platform — never to a button that cannot work.
 */
export function planConnection(manifest: ProviderManifest, runtime: PlannerRuntime): ConnectPlan {
  const blocked =
    manifest.registration === 'BLOCKED_LEGAL_OR_SECURITY' ||
    manifest.registration === 'SUSPENDED_BY_PROVIDER'
  const unsupported =
    manifest.registration === 'UNSUPPORTED' || manifest.registration === 'DEPRECATED'
  let delegatedUnavailable: ConnectPlan['delegatedUnavailable']
  const usable: AuthMethod[] = []
  for (const method of manifest.supportedAuth) {
    if (method === 'oauth' || method === 'provider_install') {
      if (blocked) delegatedUnavailable = 'SECURITY_BLOCKED'
      else if (unsupported) delegatedUnavailable = 'UNSUPPORTED_PROVIDER'
      else if (!LIVE_PHASES.has(manifest.registration)) delegatedUnavailable = 'APP_NOT_APPROVED'
      else if (!runtime.delegatedConfigured) delegatedUnavailable = 'APP_NOT_CONFIGURED'
      else usable.push(method)
      continue
    }
    if (method !== 'unsupported' && !blocked) usable.push(method)
  }
  const [first, ...rest] = usable
  const method = first ?? 'unsupported'
  return {
    providerId: manifest.providerId,
    action: ACTION[method],
    method,
    alternatives: rest.map((m) => ({ action: ACTION[m], method: m })),
    ...(delegatedUnavailable ? { delegatedUnavailable } : {}),
    writeAccess: manifest.writeAccess,
    manifestVersion: manifest.manifestVersion,
  }
}
