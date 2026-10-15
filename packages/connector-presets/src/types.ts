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

export type ApiPreset = PresetBase & {
  method: 'api'
  build: (values: FieldValues) => RestTemplate
  /**
   * The same template authenticated by OAuth consent instead of a pasted secret: `client` names
   * the server-configured OAuth application (equal to the preset id for new providers),
   * `paramName` the query parameter for the token (Bearer header when absent). Secret fields are
   * not asked for in this mode. A preset with `oauth` and no secret field is OAuth-only: its
   * template already uses the `oauth2` auth kind and it cannot be connected with a key.
   */
  oauth?: { client: string; paramName?: string; scheme?: 'OAuth' }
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
