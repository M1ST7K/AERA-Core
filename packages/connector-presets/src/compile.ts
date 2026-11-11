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
  ApiPreset,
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
    let value = typeof given === 'string' ? (field.trim === false ? given : given.trim()) : ''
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

/** Account sign-in reuses the provider's mappings/probe/sync without issuing or rotating a token. */
export function accountLoginPreset(preset: Preset): ApiPreset {
  if (preset.method !== 'api' || !preset.accountLogin)
    throw new PresetError({ preset: 'ACCOUNT_LOGIN_UNSUPPORTED' })
  return {
    ...preset,
    fields: [...preset.accountLogin.fields, ...preset.fields.filter((f) => !f.secret)],
    build: (values) => ({ ...preset.build(values), auth: { kind: 'basic' } }),
  }
}

/** An `api` preset that can be connected only through OAuth consent (no key to paste). */
export function isOAuthOnly(preset: Preset): boolean {
  return preset.method === 'api' && !!preset.oauth &&
    (preset.manualTokenAllowed === false || !preset.fields.some((f) => f.secret))
}

/**
 * Some built-in providers expose PII only as multifields. For call follow-up AERA needs equality,
 * not the phone itself: map it into a semantic `phone_hash` xref. `extractRecord` normalizes and
 * hashes that field before RawConnectorEvent is created, so neither raw nor canonical storage
 * receives the source phone. Keep this here rather than in the public catalog description.
 */
function privacyAwareFieldMaps(
  presetId: string,
  maps: Record<string, EntityFieldMap>,
): Record<string, EntityFieldMap> {
  if (presetId !== 'bitrix24') return maps
  const withPhoneHash = (map: EntityFieldMap | undefined): EntityFieldMap => ({
    ...(map ?? {}),
    crossReferences: [
      ...(map?.crossReferences ?? []).filter((xref) => xref.field !== 'phone_hash'),
      { field: 'phone_hash', path: 'PHONE[0].VALUE' },
    ],
  })
  return {
    ...maps,
    leads: withPhoneHash(maps['leads']),
    contacts: withPhoneHash(maps['contacts']),
  }
}

const BITRIX_PHONE_SELECT: Record<string, readonly string[]> = {
  leads: ['ID', 'DATE_CREATE', 'DATE_MODIFY', 'STATUS_ID', 'CONTACT_ID', 'PHONE'],
  contacts: ['ID', 'DATE_CREATE', 'DATE_MODIFY', 'NAME', 'PHONE'],
}

/** Builds and validates the REST configuration, mapping and vault secrets of an API preset. */
export function compilePreset(preset: Preset, raw: unknown): CompiledApiPreset {
  if (preset.method !== 'api') throw new PresetError({ preset: 'NOT_AN_API_PRESET' })
  const { values, secrets } = readPresetValues(preset, raw)
  const template = preset.build(values as FieldValues)
  const { fieldMaps: builtMaps, statusMaps: rawStatus, ...connection } = template
  const rawMaps = privacyAwareFieldMaps(preset.id, builtMaps)
  const configuredConnection =
    preset.id === 'bitrix24'
      ? {
          ...connection,
          resources: connection.resources.map((resource) => {
            const key = typeof resource['key'] === 'string' ? resource['key'] : null
            const selected = key === null ? undefined : BITRIX_PHONE_SELECT[key]
            if (!selected) return resource
            return {
              ...resource,
              query: {
                ...(resource.query ?? {}),
                ...Object.fromEntries(selected.map((field, index) => [`select[${index}]`, field])),
              },
            }
          }),
        }
      : connection
  const config = parseRestConfig({ ...configuredConnection, template: preset.id })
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
  const { client, paramName, scheme, headerName } = preset.oauth
  const plain: Preset = { ...preset, fields: preset.fields.filter((f) => !f.secret) }
  const compiled = compilePreset(
    {
      ...plain,
      method: 'api',
      build: (values) => ({
        ...preset.build(values),
        auth: {
          kind: 'oauth2',
          client,
          ...(paramName ? { paramName } : {}),
          ...(scheme ? { scheme } : {}),
          ...(headerName ? { headerName } : {}),
        },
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
 * Performance reports may contain several campaign/ad rows in the same period. Their event and
 * canonical identities therefore include all available report dimensions and the period bounds.
 * Discrete marketing events (email opens/clicks) keep their provider event id.
 */
function eventIdentityPaths(mapping: WebhookEventMapping): string[] {
  if (mapping.entityType !== 'marketing_performance' || mapping.constants?.['event_type'])
    return mapping.eventId
  return [
    mapping.externalId,
    mapping.fields['ad_group_id'],
    mapping.fields['ad_id'],
    mapping.fields['period_start'],
    mapping.fields['period_end'],
  ].filter((path): path is string => typeof path === 'string' && path.length > 0)
}

/**
 * What the integration platform sends for one source record: the mapping applied to the record
 * the platform's trigger or action delivers. Used for instructions and mapping tests.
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
    fields[field] =
      field === 'amount' || field === 'confirmed' ? value : (scalarString(value) ?? value)
  }
  const identity = eventIdentityPaths(mapping)
    .map((p) => read(p) ?? '')
    .join(':')
  return {
    event_id: identity,
    occurred_at: read(mapping.occurredAt) ?? '',
    entity_type: mapping.entityType,
    operation,
    external_id:
      mapping.entityType === 'marketing_performance' ? identity : (read(mapping.externalId) ?? ''),
    fields,
  }
}

/** The JSON body to paste into the platform, with source fields shown as `{{field}}`. */
export function webhookBodyTemplate(mapping: WebhookEventMapping): Record<string, unknown> {
  const ref = (path: string) => `{{${path}}}`
  const identity = eventIdentityPaths(mapping).map(ref).join(':')
  return {
    event_id: identity,
    occurred_at: ref(mapping.occurredAt),
    entity_type: mapping.entityType,
    operation: 'updated',
    external_id:
      mapping.entityType === 'marketing_performance' ? identity : ref(mapping.externalId),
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
  if (preset.id === 'tilda')
    return locale === 'ru'
      ? [
          'Создайте источник Tilda в AERA и сохраните выданные HTTPS-адрес и секрет: секрет отображается только один раз.',
          'Tilda → Настройки сайта → Формы → Webhook: вставьте адрес AERA. В настройках API-ключа выберите способ HEADER, имя X-AERA-Token и значение — секрет AERA. Не включайте передачу cookies.',
          'Подключите Webhook к формам, сохраните настройки и опубликуйте страницы. Не нужен Albato, Zapier или маркетплейс интеграций.',
          'Отправьте настоящую тестовую заявку: ответ test=test проверяет адрес, но не означает, что AERA приняла реальные данные.',
        ]
      : [
          'Create the Tilda source in AERA and save its HTTPS URL and one-time secret.',
          'In Tilda Site Settings → Forms → Webhook, paste the AERA URL. Configure API key method HEADER, name X-AERA-Token and the AERA secret as its value. Do not enable cookies.',
          'Attach the Webhook receiver to forms and publish the pages. No paid intermediary or marketplace registration is required.',
          'Submit a real test form: the test=test handshake checks the endpoint only, not real data delivery.',
        ]
  const names = preset.integrators.map((i) => INTEGRATOR_NAMES[i.id]).join(' / ')
  const triggers = preset.events
    .filter((event) => (event.sourceKind ?? 'trigger') === 'trigger')
    .map((event) => event.trigger[locale])
  const actions = preset.events
    .filter((event) => event.sourceKind === 'action')
    .map((event) => event.trigger[locale])
  const action = preset.integrators.map((i) => HTTP_ACTION[i.id][locale]).join(' / ')
  const sourceStep =
    locale === 'ru'
      ? actions.length > 0 && triggers.length === 0
        ? `Создайте сценарий по расписанию и добавьте действие ${preset.name}: ${actions.join('; ')}.`
        : actions.length > 0
          ? `Создайте сценарий с триггером ${preset.name}: ${triggers.join('; ')}. Для отчётных данных добавьте действие ${preset.name}: ${actions.join('; ')} по расписанию.`
          : `Создайте сценарий с триггером ${preset.name}: ${triggers.join('; ')}.`
      : actions.length > 0 && triggers.length === 0
        ? `Create a scheduled automation and add the ${preset.name} action: ${actions.join('; ')}.`
        : actions.length > 0
          ? `Create a scenario with the ${preset.name} trigger: ${triggers.join('; ')}. For report data, also run the ${preset.name} action on a schedule: ${actions.join('; ')}.`
          : `Create a scenario with the ${preset.name} trigger: ${triggers.join('; ')}.`
  return locale === 'ru'
    ? [
        `Откройте ${names} и подключите аккаунт ${preset.name} (вход выполняется на стороне платформы, AERA не получает ваш пароль).`,
        sourceStep,
        `Добавьте действие ${action}: метод POST, адрес — URL вебхука AERA, заголовки Content-Type: application/json и X-AERA-Token: секрет AERA.`,
        'Вставьте в тело запроса JSON из шаблона ниже и сопоставьте поля в {{…}} с полями исходного шага. Суммы можно передавать как есть — AERA переведёт их в минорные единицы по валюте.',
        'Включите сценарий. Повторная отправка того же события безопасна: AERA учитывает его один раз.',
      ]
    : [
        `Open ${names} and connect your ${preset.name} account (sign-in happens on the platform; AERA never sees your password).`,
        sourceStep,
        `Add the action ${action}: method POST, URL — the AERA webhook URL, headers Content-Type: application/json and X-AERA-Token: the AERA secret.`,
        'Paste the JSON template below as the body and map the {{…}} placeholders to the source-step fields. Amounts may be sent as-is; AERA converts them to currency minor units.',
        'Turn the scenario on. Re-sending the same event is safe: AERA counts it once.',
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
    ...(preset.method === 'api' && preset.accountLogin
      ? {
          accountLogin: {
            notice: preset.accountLogin.notice[locale],
            fields: accountLoginPreset(preset).fields.map((f) => ({
              ...field(f),
              // The username is encrypted server-side but remains readable while signing in.
              secret: f.secret !== 'username' && f.secret !== undefined,
            })),
          },
        }
      : {}),
    // Intercom and similarly restricted providers must never solicit private tokens
    // from someone else's workspace, even via the ordinary catalog form.
    fields: preset.fields.filter((f) => !(isOAuthOnly(preset) && f.secret)).map(field),
    integrators:
      preset.method === 'integrator'
        ? preset.integrators.map((i) => ({ id: i.id, name: INTEGRATOR_NAMES[i.id], url: i.url }))
        : [],
    ...(preset.method === 'api' && preset.oauth ? { oauth: true as const } : {}),
    ...(preset.method === 'api' && isOAuthOnly(preset) ? { oauthOnly: true as const } : {}),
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

/** A compact catalog summary for docs/static exports. Runtime `PRESETS` remains the source of truth. */
export function catalogSummary(presets: readonly Preset[]) {
  return presets.map((p) => ({
    id: p.id,
    name: p.name,
    category: p.category,
    region: p.region,
    method: p.method,
    integrators: p.method === 'integrator' ? p.integrators.map((i) => i.id) : [],
    ...(p.method === 'api' && p.oauth ? { oauth: true as const } : {}),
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

/**
 * Ad platforms: whether the campaign's links carry its id as `utm_campaign`. Only when the
 * customer says so does AERA compute per-campaign ROMI (ADR-018); it never guesses.
 */
export const utmCampaignField = (): PresetField =>
  text(
    'utmCampaign',
    L('utm_campaign в ссылках объявлений', 'utm_campaign in ad links'),
    L(
      'Выберите «ID кампании», если ссылки объявлений передают utm_campaign, равный ID кампании (макросом площадки). Тогда AERA посчитает ROMI по каждой кампании; иначе — только общий.',
      'Choose "Campaign ID" if ad links pass utm_campaign equal to the campaign ID (via the platform macro). AERA then computes ROMI per campaign; otherwise only the total.',
    ),
    {
      default: 'none',
      options: [
        { value: 'none', label: L('Не передаётся', 'Not passed') },
        { value: 'id', label: L('ID кампании', 'Campaign ID') },
      ],
    },
  )

const UTM_VALUE = /^[A-Za-z0-9._-]{1,64}$/

/**
 * Ad platforms: the `utm_source` / `utm_medium` the account's ad links carry. They make the
 * account's spend belong to that acquisition channel, so CAC per channel divides the channel's
 * own spend. Empty means the channel of this spend is unknown, never guessed.
 */
export const adChannelFields = (): PresetField[] => [
  text(
    'utmSource',
    L('utm_source в ссылках объявлений', 'utm_source in ad links'),
    L(
      'Значение utm_source, которое передают все объявления этого кабинета, например yandex. Пусто — канал расходов неизвестен, CAC по каналу не считается.',
      'The utm_source every ad of this account passes, e.g. yandex. Empty means the spend channel is unknown and CAC per channel is not computed.',
    ),
    { optional: true, pattern: UTM_VALUE },
  ),
  text(
    'utmMedium',
    L('utm_medium в ссылках объявлений', 'utm_medium in ad links'),
    L(
      'Значение utm_medium этих объявлений, например cpc. Используется вместе с utm_source.',
      'The utm_medium of these ads, e.g. cpc. Used together with utm_source.',
    ),
    { optional: true, pattern: UTM_VALUE },
  ),
]

/** The full `utm` rule of an ad spend field map: campaign id plus the declared channel. */
export const adUtmMap = (v: Record<string, string | undefined>, campaignIdPath: string) => {
  const utm = {
    ...(v['utmCampaign'] === 'id' ? { campaign: { path: campaignIdPath } } : {}),
    ...(v['utmSource'] ? { source: { fixed: v['utmSource'] } } : {}),
    ...(v['utmSource'] && v['utmMedium'] ? { medium: { fixed: v['utmMedium'] } } : {}),
  }
  return Object.keys(utm).length ? { utm } : {}
}
