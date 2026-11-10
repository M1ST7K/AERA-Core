import type { GenericEntityType } from '@aera/connector-generic-webhook'
import type { SecretField } from '@aera/connector-rest'
import type { CanonicalType, EntityFieldMap, OutcomeState } from '@aera/domain'

/**
 * Catalog of named business systems. Provider specifics live here, in the connector layer;
 * everything a preset produces is ordinary configuration of the provider-neutral REST or
 * generic-webhook connectors, validated by their own parsers.
 */
export const PRESET_CATEGORIES = [
  'crm',
  'sales',
  'ecommerce',
  'marketplace',
  'payments',
  'accounting',
  'booking',
  'analytics',
  'advertising',
  'marketing',
  'support',
  'other',
] as const
export type PresetCategory = (typeof PRESET_CATEGORIES)[number]
export type PresetRegion = 'ru' | 'global'
export type PresetMethod = 'native' | 'api' | 'integrator'
export type Integrator = 'albato' | 'make' | 'zapier' | 'apix-drive'

export type Localized = { ru: string; en: string }

/** One input the customer fills in. `secret` fields go to the vault, never into config. */
export type PresetField = {
  key: string
  label: Localized
  /** Where to find the value in the system's settings. */
  help: Localized
  secret?: SecretField
  placeholder?: string
  /** Validation of the trimmed value. */
  pattern?: RegExp
  optional?: boolean
  /** Passwords must not lose significant leading/trailing spaces. */
  trim?: boolean
  default?: string
  options?: Array<{ value: string; label: Localized }>
}

export type FieldValues = Readonly<Record<string, string>>
export type StatusMaps = Partial<Record<CanonicalType, Record<string, OutcomeState>>>

/** Raw (untrusted-shape) REST configuration; `compilePreset` validates it with connector-rest. */
export type RestTemplate = {
  baseUrl: string
  auth: Record<string, unknown>
  staticHeaders?: Record<string, string>
  timezone?: string
  resources: Array<Record<string, unknown>>
  fieldMaps: Record<string, EntityFieldMap>
  statusMaps?: StatusMaps
}

type PresetBase = {
  id: string
  name: string
  category: PresetCategory
  region: PresetRegion
  /** Official documentation the preset was written against. */
  docsUrl: string
  /** What AERA reads from the system, one line. */
  reads: Localized
  fields: PresetField[]
  /** Known limits of the integration, shown to the customer. */
  notes?: Localized
  /**
   * Direct link to the page where the key is issued, only when the provider's official docs
   * name that page. May contain `{{field}}` placeholders of this preset's fields.
   */
  keyUrl?: string
  /** Short path to the key on that page, from the same docs. */
  keySteps?: Localized
}

export type NativePreset = PresetBase & {
  method: 'native'
  connectorKey: string
  /** Required by provider-neutral native connectors such as the AERA Generic Webhook. */
  entityTypes?: GenericEntityType[]
}

/** Declarative differences of an OAuth provider from the ordinary authorization-code flow. */
export type OAuthPresetConfig = {
  client: string
  paramName?: string
  /** Access token in this dedicated provider header, without a Bearer prefix. */
  headerName?: string
  scheme?: 'OAuth'
  /** Consent-request differences whose values may depend on validated non-secret preset fields. */
  authorize?: {
    /**
     * OAuth scope with `{{field}}` placeholders, e.g. `{{environmentUrl}}/user_impersonation`.
     * Placeholders are resolved only from the preset values already validated before consent.
     */
    scopeTemplate?: string
    /** Reject token grants omitting required request scopes; otherwise only record granted set. */
    requireGrantedScopes?: boolean
  }
  /** Values returned by the browser callback. They are server context, never customer input. */
  callback?: {
    /** Query/body field carrying the authorization code; `code` by default. */
    codeParam?: string
    /** Preset value key → callback field name (for example `companyId: realmId`). */
    values?: Readonly<Record<string, string>>
  }
  /** Parameter names used by the provider's authorization-code token exchange. */
  tokenRequest?: {
    codeParam?: string
    clientIdParam?: string
    clientSecretParam?: string
    /** `false` omits the field; otherwise defaults to `grant_type`. */
    grantTypeParam?: string | false
    /** `false` omits the field; otherwise defaults to `redirect_uri`. */
    redirectUriParam?: string | false
    /** New public Shopify apps must request expiring offline tokens with a refresh grant. */
    expiringOffline?: true
  }
  /**
   * Provider token endpoint selected from trusted callback context (for multi-DC OAuth). The
   * resolved full endpoint must also be present in the server-configured OAuth client allowlist.
   */
  tokenEndpoint?: {
    /** Server-context key populated by `callback.values`, e.g. `accountsServer`. */
    context: string
    /** Fixed path appended to the validated callback origin, e.g. `/oauth/v2/token`. */
    path: string
  }
  /**
   * Server-context key (from `callback.values`) whose value is appended as one numeric path
   * segment to the server-configured token URL, e.g. Ecwid's `/api/oauth/token/{store_id}`.
   */
  tokenPathValue?: string
  /**
   * A second call at the same token URL that trades the code-exchanged token for a longer-lived
   * one (Meta `grant_type=fb_exchange_token`), with the client credentials and `tokenParam`.
   */
  tokenUpgrade?: { grantType: string; tokenParam: string }
  /** Paths inside the token response and values that must feed the REST preset. */
  tokenResponse?: {
    /** Defaults to `access_token`; dotted paths are supported. */
    accessTokenPath?: string
    /** Defaults to `refresh_token`; `false` means the provider has no refresh token. */
    refreshTokenPath?: string | false
    /** Defaults to `expires_in`; `false` means the access token has no declared expiry. */
    expiresInPath?: string | false
    /** Preset value key → token-response path (for example `apiBaseUrl: instance_url`). */
    values?: Readonly<Record<string, string>>
    /**
     * One HTTPS provider-owned account origin (e.g. `https://acme.pipedrive.com`) can
     * yield a validated, single-label subdomain. Never trust an arbitrary response host
     * as a REST base URL or accept a multi-label account supplied by the browser.
     */
    originSubdomains?: Readonly<Record<string, { path: string; domain: string }>>
  }
}

export type ApiPreset = PresetBase & {
  method: 'api'
  build: (values: FieldValues) => RestTemplate
  /** Official account sign-in; the existing REST runtime encrypts these Basic credentials. */
  accountLogin?: { fields: PresetField[]; notice: Localized }
  /**
   * The same template authenticated by OAuth consent instead of a pasted secret: `client` names
   * the server-configured OAuth application (equal to the preset id for new providers),
   * `paramName` the query parameter for the token (Bearer header when absent). Secret fields are
   * not asked for in this mode. A preset with `oauth` and no secret field is OAuth-only: its
   * template already uses the `oauth2` auth kind and it cannot be connected with a key.
   */
  oauth?: OAuthPresetConfig
  /** For providers that forbid collecting customer-owned private API tokens.
   * Existing encrypted legacy connections keep working, but new manual preset
   * setup and public secret fields are disabled. OAuth consent is mandatory.
   */
  manualTokenAllowed?: false
  /**
   * Required values that name the provider account (portal, shop, property). They must reach the
   * compiled request, so a reconnect that keeps the source's identity provably keeps its account.
   * Without them a key or consent from another account looks identical, and the source cannot be
   * reconnected in place, only added anew.
   */
  account?: readonly string[]
  /**
   * Values read from the system with the customer's credentials before building, for ids the
   * customer cannot easily find (e.g. the organization URI). One authenticated GET.
   */
  discover?: {
    baseUrl: string
    auth: Record<string, unknown>
    path: string
    values: Record<string, string>
  }
}

/** Where a canonical event field comes from in the record the integration platform delivers. */
export type WebhookEventMapping = {
  entityType: GenericEntityType
  /**
   * `trigger` starts the automation from a provider event; `action` is a provider read/report
   * executed after a schedule trigger. Omitted keeps the legacy trigger behaviour.
   */
  sourceKind?: 'trigger' | 'action'
  /** The platform trigger/action to choose, e.g. "Updated opportunity" or "Get ad report". */
  trigger: Localized
  externalId: string
  /** Paths joined with ':' — a change of any of them is a new event. */
  eventId: string[]
  occurredAt: string
  /** AERA Generic Event field → source path. */
  fields: Partial<
    Record<
      | 'label'
      | 'status'
      | 'amount'
      | 'currency'
      | 'customer_id'
      | 'lead_id'
      | 'outcome_id'
      | 'confirmed'
      | 'direction'
      | 'aera_lead_id'
      | 'event_type'
      | 'period_start'
      | 'period_end'
      | 'campaign_id'
      | 'campaign_name'
      | 'ad_group_id'
      | 'ad_id'
      | 'impressions'
      | 'clicks'
      | 'spend'
      | 'spend_minor'
      | 'conversions'
      | 'conversion_value'
      | 'conversion_value_minor',
      string
    >
  >
  /** Constant fields, e.g. `{ outcome_type: 'opportunity' }` or `{ event_type: 'email_open' }`. */
  constants?: Record<string, string | boolean>
}

export type IntegratorPreset = PresetBase & {
  method: 'integrator'
  integrators: Array<{ id: Integrator; url: string }>
  /** Why there is no direct API preset. */
  reason: Localized
  events: WebhookEventMapping[]
  statusMaps?: StatusMaps
}

export type Preset = NativePreset | ApiPreset | IntegratorPreset

export const CONNECTION_CATEGORY = {
  crm: 'crm',
  sales: 'sales',
  ecommerce: 'orders',
  marketplace: 'orders',
  payments: 'payments',
  accounting: 'erp',
  booking: 'bookings',
  analytics: 'other',
  advertising: 'advertising',
  marketing: 'other',
  support: 'other',
  other: 'other',
} as const satisfies Record<PresetCategory, string>
