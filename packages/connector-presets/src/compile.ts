import type { GenericEvent } from '@aera/connector-generic-webhook'
import {
  createRestClient,
  parseFieldMaps,
  parseRestConfig,
  parseRestSecrets,
  parseStatusMaps,
  readPath,
  scalarString,
  type RestConfig,
  type RestConnectorOptions,
  type RestSecrets,
} from '@aera/connector-rest'
import type { EntityFieldMap, MappingProfile } from '@aera/domain'
import type {
  FieldValues,
  Integrator,
  IntegratorPreset,
  Localized,
  Preset,
  PresetField,
  WebhookEventMapping,
} from './types'

export class PresetError extends Error {
  constructor(readonly errors: Record<string, string>) {
    super('Invalid preset values')
    this.name = 'PresetError'
  }
}

const MAX_VALUE = 4_096

/**
 * Splits customer input into non-secret values (used to build configuration) and secrets
 * (vault field → value). Unknown keys are ignored; nothing is echoed back.
 */
export function readPresetValues(
  preset: Preset,
  raw: unknown,
  options: { beforeDiscovery?: boolean } = {},
): { values: Record<string, string>; secrets: RestSecrets } {
  const input = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<
    string,
    unknown
  >
  const errors: Record<string, string> = {}
  const values: Record<string, string> = {}
  const secrets: RestSecrets = {}
  for (const field of preset.fields) {
    const given = input[field.key]
    let value = typeof given === 'string' ? given.trim() : ''
    if (!value && field.default !== undefined) value = field.default
    if (!value) {
      if (!field.optional) errors[field.key] = 'REQUIRED'
      continue
    }
    // eslint-disable-next-line no-control-regex
    if (value.length > MAX_VALUE || /[\u0000-\u001f\u007f]/.test(value))
      errors[field.key] = 'INVALID_VALUE'
    else if (field.options && !field.options.some((o) => o.value === value))
      errors[field.key] = 'INVALID_VALUE'
    else if (field.pattern && !field.pattern.test(value)) errors[field.key] = 'INVALID_FORMAT'
    else if (field.secret) secrets[field.secret] = value
    else values[field.key] = value
  }
  if (preset.method === 'api' && !options.beforeDiscovery)
    for (const key of Object.keys(preset.discover?.values ?? {})) {
      const given = input[key]
      if (typeof given === 'string' && given.length <= 512 && /^[\x21-\x7e]+$/.test(given))
        values[key] = given
      else errors[key] = 'NOT_DISCOVERED'
    }
  if (Object.keys(errors).length > 0) throw new PresetError(errors)
  return { values, secrets }
}

export type CompiledApiPreset = {
  config: RestConfig
  secrets: RestSecrets
  fieldMaps: Record<string, EntityFieldMap>
  statusMaps: MappingProfile['statusMaps']
}

/**
 * Runs the preset's discovery request (if any) and returns the input extended with the
 * discovered values. Discovered values never override what the customer entered.
 */
export async function discoverPresetValues(
  preset: Preset,
  raw: unknown,
  options: Omit<RestConnectorOptions, 'config' | 'capabilities'>,
): Promise<Record<string, unknown>> {
  const input = { ...((raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>) }
  if (preset.method !== 'api' || !preset.discover) return input
  const { secrets } = readPresetValues(preset, input, { beforeDiscovery: true })
  const config = parseRestConfig({
    baseUrl: preset.discover.baseUrl,
    auth: preset.discover.auth,
    resources: [
      { key: 'discover', entityType: 'customer', path: preset.discover.path, idPath: 'id' },
    ],
  })
  if (!config.ok) throw new PresetError(prefixed('discover', config.errors))
  const client = createRestClient({ ...options, config: config.value })
  const response = await client.request(
    config.value.resources[0]!,
    secrets as Record<string, string>,
    null,
  )
  for (const [key, path] of Object.entries(preset.discover.values)) {
    const value = scalarString(readPath(response.body, path))
    if (!value) throw new PresetError({ [key]: 'NOT_DISCOVERED' })
    if (input[key] === undefined || input[key] === '') input[key] = value
  }
  return input
}

/** Builds and validates the REST configuration, mapping and vault secrets of an API preset. */
export function compilePreset(preset: Preset, raw: unknown): CompiledApiPreset {
  if (preset.method !== 'api') throw new PresetError({ preset: 'NOT_AN_API_PRESET' })
  const { values, secrets } = readPresetValues(preset, raw)
  const template = preset.build(values as FieldValues)
  const { fieldMaps: rawMaps, statusMaps: rawStatus, ...connection } = template
  const config = parseRestConfig({ ...connection, template: preset.id })
  if (!config.ok) throw new PresetError(prefixed('config', config.errors))
  const parsedSecrets = parseRestSecrets(config.value.auth, secrets)
  if (!parsedSecrets.ok) throw new PresetError(secretErrors(preset, parsedSecrets.errors))
  const fieldMaps = parseFieldMaps(rawMaps)
  const statusMaps = parseStatusMaps(rawStatus ?? {})
  if (!fieldMaps.ok) throw new PresetError(prefixed('mapping', fieldMaps.errors))
  if (!statusMaps.ok) throw new PresetError(prefixed('mapping', statusMaps.errors))
  return {
    config: config.value,
    secrets: parsedSecrets.value,
    fieldMaps: fieldMaps.value,
    statusMaps: statusMaps.value,
  }
}

/**
 * The preset's template on the provider-neutral `oauth2` auth kind: tokens come from the
 * OAuth consent flow (vault), not from customer input, so secret fields are not read.
 */
export function compileOAuthPreset(preset: Preset, raw: unknown): CompiledApiPreset {
  if (preset.method !== 'api' || !preset.oauth)
    throw new PresetError({ preset: 'OAUTH_NOT_SUPPORTED' })
  const { client, paramName } = preset.oauth
  const plain: Preset = { ...preset, fields: preset.fields.filter((f) => !f.secret) }
  const compiled = compilePreset(
    {
      ...plain,
      method: 'api',
      build: (values) => ({
        ...preset.build(values),
        auth: { kind: 'oauth2', client, ...(paramName ? { paramName } : {}) },
      }),
    } as Preset,
    raw,
  )
  return { ...compiled, secrets: {} }
}

const prefixed = (prefix: string, errors: Record<string, string>) =>
  Object.fromEntries(Object.entries(errors).map(([k, v]) => [`${prefix}.${k}`, v]))

/** Vault errors are reported on the customer-facing field that feeds that vault slot. */
function secretErrors(preset: Preset, errors: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(errors).map(([key, code]) => {
      const slot = key.replace(/^secrets\./, '')
      return [preset.fields.find((f) => f.secret === slot)?.key ?? key, code]
    }),
  )
}

/**
 * What the integration platform sends for one source record: the mapping applied to the record
 * delivered by the selected provider trigger or report action. Used for examples and tests.
 */
export function buildGenericEvent(
  mapping: WebhookEventMapping,
  record: unknown,
  operation: GenericEvent['operation'] = 'updated',
): GenericEvent {
  const read = (path: string) => scalarString(readPath(record, path))
  const fields: Record<string, unknown> = { ...(mapping.constants ?? {}) }
  for (const [field, path] of Object.entries(mapping.fields)) {
    const value = readPath(record, path)
    if (value === undefined || value === null || value === '') continue
    // Identifiers and statuses travel as strings; amounts and flags keep their type.
    fields[field] =
      field === 'amount' || field === 'confirmed' ? value : (scalarString(value) ?? value)
  }
  return {
    event_id: mapping.eventId.map((p) => read(p) ?? '').join(':'),
    occurred_at: read(mapping.occurredAt) ?? '',
    entity_type: mapping.entityType,
    operation,
    external_id: read(mapping.externalId) ?? '',
    fields,
  }
}

/** The JSON body to paste into the platform, with source fields shown as `{{field}}`. */
export function webhookBodyTemplate(mapping: WebhookEventMapping): Record<string, unknown> {
  const ref = (path: string) => `{{${path}}}`
  return {
    event_id: mapping.eventId.map(ref).join(':'),
    occurred_at: ref(mapping.occurredAt),
    entity_type: mapping.entityType,
    operation: 'updated',
    external_id: ref(mapping.externalId),
    fields: {
      ...(mapping.constants ?? {}),
      ...Object.fromEntries(Object.entries(mapping.fields).map(([k, p]) => [k, ref(p)])),
    },
  }
}

const INTEGRATOR_NAMES: Record<Integrator, string> = {
  albato: 'Albato',
  make: 'Make',
  zapier: 'Zapier',
  'apix-drive': 'ApiX-Drive',
}

const HTTP_ACTION: Record<Integrator, Localized> = {
  albato: { ru: '«Webhooks» → «Отправить данные»', en: '"Webhooks" → "Send data"' },
  make: { ru: 'HTTP → «Make a request»', en: 'HTTP → "Make a request"' },
  zapier: { ru: 'Webhooks by Zapier → «POST»', en: 'Webhooks by Zapier → "POST"' },
  'apix-drive': { ru: '«Webhooks» → «Отправить данные»', en: '"Webhooks" → "Send data"' },
}

/** Step-by-step instructions; the URL and token are shown separately, once, after creation. */
export function integratorSteps(preset: IntegratorPreset, locale: 'ru' | 'en'): string[] {
  const names = preset.integrators.map((i) => INTEGRATOR_NAMES[i.id]).join(' / ')
  const webhookAction = preset.integrators.map((i) => HTTP_ACTION[i.id][locale]).join(' / ')
  const triggerSources = preset.events.filter(
    (event) => (event.sourceKind ?? (event.entityType === 'marketing_performance' ? 'action' : 'trigger')) === 'trigger',
  )
  const actionSources = preset.events.filter(
    (event) => (event.sourceKind ?? (event.entityType === 'marketing_performance' ? 'action' : 'trigger')) === 'action',
  )
  const triggers = triggerSources.map((event) => event.trigger[locale]).join('; ')
  const actions = actionSources.map((event) => event.trigger[locale]).join('; ')

  const sourceStepRu =
    actionSources.length > 0 && triggerSources.length === 0
      ? `Создайте сценарий по расписанию (например, раз в час), затем добавьте действие ${preset.name}: ${actions}.`
      : actionSources.length > 0
        ? `Для событий используйте триггер ${preset.name}: ${triggers}. Для отчётов создайте сценарий по расписанию и добавьте действие ${preset.name}: ${actions}.`
        : `Создайте сценарий с триггером ${preset.name}: ${triggers}.`
  const sourceStepEn =
    actionSources.length > 0 && triggerSources.length === 0
      ? `Create a scheduled automation (for example hourly), then add the ${preset.name} action: ${actions}.`
      : actionSources.length > 0
        ? `For events use the ${preset.name} trigger: ${triggers}. For reports create a scheduled automation and add the ${preset.name} action: ${actions}.`
        : `Create an automation with the ${preset.name} trigger: ${triggers}.`

  return locale === 'ru'
    ? [
        `Откройте ${names} и подключите аккаунт ${preset.name} (вход выполняется на стороне платформы, AERA не получает ваш пароль).`,
        sourceStepRu,
        `Добавьте действие ${webhookAction}: метод POST, адрес — URL вебхука AERA, заголовки Content-Type: application/json и X-AERA-Token: секрет AERA.`,
        'Вставьте в тело запроса JSON из шаблона ниже и сопоставьте поля в {{…}} с полями шага-источника. Суммы можно передавать как есть (в рублях, долларах) — AERA переведёт их в копейки/центы по валюте.',
        'Включите сценарий. Повторная отправка того же события безопасна: AERA учитывает его один раз.',
      ]
    : [
        `Open ${names} and connect your ${preset.name} account (sign-in happens on the platform; AERA never sees your password).`,
        sourceStepEn,
        `Add the ${webhookAction} action: method POST, URL — the AERA webhook URL, headers Content-Type: application/json and X-AERA-Token: the AERA secret.`,
        'Paste the JSON template below as the body and map the {{…}} placeholders to fields from the source step. Amounts may be sent as-is (dollars, roubles); AERA converts them to minor units by currency.',
        'Turn the automation on. Re-sending the same event is safe: AERA counts it once.',
      ]
}

export type PublicPresetField = {
  key: string
  label: string
  help: string
  secret: boolean
  placeholder: string | null
  optional: boolean
  default: string | null
  pattern: string | null
  options: Array<{ value: string; label: string }> | null
}

/**
 * Catalog entry safe to send to clients: localized labels, required inputs and instructions.
 * No endpoint templates, mapping internals or secrets.
 */
export function publicPreset(preset: Preset, locale: 'ru' | 'en') {
  const field = (f: PresetField): PublicPresetField => ({
    key: f.key,
    label: f.label[locale],
    help: f.help[locale],
    secret: f.secret !== undefined,
    placeholder: f.placeholder ?? null,
    optional: f.optional === true,
    default: f.default ?? null,
    pattern: f.pattern?.source ?? null,
    options: f.options?.map((o) => ({ value: o.value, label: o.label[locale] })) ?? null,
  })
  return {
    id: preset.id,
    name: preset.name,
    category: preset.category,
    region: preset.region,
    method: preset.method,
    docsUrl: preset.docsUrl,
    reads: preset.reads[locale],
    notes: preset.notes?.[locale] ?? null,
    ...(preset.keyUrl ? { keyUrl: preset.keyUrl } : {}),
    ...(preset.keySteps ? { keySteps: preset.keySteps[locale] } : {}),
    fields: preset.fields.map(field),
    integrators:
      preset.method === 'integrator'
        ? preset.integrators.map((i) => ({ id: i.id, name: INTEGRATOR_NAMES[i.id], url: i.url }))
        : [],
    instructions:
      preset.method === 'integrator'
        ? {
            reason: preset.reason[locale],
            steps: integratorSteps(preset, locale),
            events: preset.events.map((e) => ({
              entityType: e.entityType,
              trigger: e.trigger[locale],
              bodyTemplate: webhookBodyTemplate(e),
            })),
          }
        : null,
  }
}

export type PublicPreset = ReturnType<typeof publicPreset>

/** The website catalog (docs/integrations/catalog.json). */
export function catalogSummary(presets: readonly Preset[]) {
  return presets.map((p) => ({
    id: p.id,
    name: p.name,
    category: p.category,
    region: p.region,
    method: p.method,
    integrators: p.method === 'integrator' ? p.integrators.map((i) => i.id) : [],
    docsUrl: p.docsUrl,
    description: { ru: p.reads.ru, en: p.reads.en },
  }))
}

// ---------------------------------------------------------------------------------------------
// Field builders shared by catalog entries.

export const HOST =
  /^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)+$/i
export const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/i
export const BASE_URL = /^https?:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/i
export const DIGITS = /^\d{1,20}$/
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const CURRENCY = /^[A-Z]{3}$/
export const OFFSET = /^[+-](?:0\d|1[0-4]):[0-5]\d$/

export function text(
  key: string,
  label: Localized,
  help: Localized,
  options: Omit<PresetField, 'key' | 'label' | 'help'> = {},
): PresetField {
  return { key, label, help, ...options }
}

export function secret(
  key: string,
  slot: NonNullable<PresetField['secret']>,
  label: Localized,
  help: Localized,
): PresetField {
  return { key, label, help, secret: slot }
}

export const currencyField = (value = 'RUB'): PresetField =>
  text(
    'currency',
    { ru: 'Валюта сумм', en: 'Currency of amounts' },
    {
      ru: 'Код ISO 4217 валюты, в которой система хранит суммы (RUB, USD, EUR…).',
      en: 'ISO 4217 code of the currency the system stores amounts in (USD, EUR, RUB…).',
    },
    { default: value, pattern: CURRENCY, placeholder: value },
  )

export const timezoneField = (value = '+03:00'): PresetField =>
  text(
    'timezone',
    { ru: 'Часовой пояс аккаунта', en: 'Account time zone' },
    {
      ru: 'Смещение от UTC, в котором система пишет даты без пояса (Москва — +03:00).',
      en: 'UTC offset the system uses for dates written without a zone (Moscow is +03:00).',
    },
    { default: value, pattern: OFFSET, placeholder: value },
  )

/** `name` → `name.<suffix>`; a full host is kept; scheme and slashes are stripped. */
export function hostOf(value: string | undefined, suffix?: string): string {
  const host = (value ?? '')
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .toLowerCase()
  return suffix && !host.includes('.') ? `${host}.${suffix}` : host
}

export const trimUrl = (value: string | undefined) => (value ?? '').replace(/\/+$/, '')

/** An account name or host, optionally pasted with the scheme. */
export const ACCOUNT = /^(?:https?:\/\/)?[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?\/?$/i

export const L = (ru: string, en: string): Localized => ({ ru, en })