import { L, text } from './compile'
import { REQUIRED_PRESETS } from './required-integrations'
import type {
  IntegratorPreset,
  NativePreset,
  Preset,
  StatusMaps,
  WebhookEventMapping,
} from './types'

const GENERIC_TYPES = [
  'customer',
  'lead',
  'opportunity',
  'booking',
  'order',
  'payment',
  'marketing_performance',
] as const

const GENERIC_TYPES_PATTERN = new RegExp(
  `^(?:${GENERIC_TYPES.join('|')})(?:\\s*,\\s*(?:${GENERIC_TYPES.join('|')}))*$`,
)

const genericTypesField = text(
  'entityTypes',
  L('Какие данные будет отправлять система', 'Data types this system will send'),
  L(
    'Укажите через запятую только фактически отправляемые типы: customer, lead, opportunity, booking, order, payment, marketing_performance. Для lead/opportunity/booking/order передавайте канонический status AERA.',
    'Comma-separate only the types actually sent: customer, lead, opportunity, booking, order, payment, marketing_performance. For lead/opportunity/booking/order send an AERA canonical status.',
  ),
  { placeholder: 'lead,booking,payment', pattern: GENERIC_TYPES_PATTERN },
)

const genericFlowField = text(
  'flowKey',
  L('Код независимого потока (необязательно)', 'Independent stream code (optional)'),
  L(
    'Указывайте только если создаёте отдельный сценарий. Код должен быть уникальным в рамках этого провайдера, но сам по себе не подтверждает аккаунт отправителя.',
    'Use only for a separate scenario. This code must be unique for this provider, but does not authenticate the upstream sender.',
  ),
  { placeholder: 'branch_west', pattern: /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/, optional: true },
)

const statusBearing = new Set(['lead', 'opportunity', 'booking', 'order'])

function canonicalCreated(event: WebhookEventMapping): WebhookEventMapping {
  const { status: _nativeStatus, ...fields } = event.fields
  return {
    ...event,
    fields,
    constants: { ...(event.constants ?? {}), status: 'created' },
  }
}

function hardenIntegrator(preset: IntegratorPreset): IntegratorPreset {
  const events = preset.events.map((event) => {
    if (event.entityType === 'lead') return canonicalCreated(event)
    if (preset.id === 'altegio' && event.entityType === 'booking') return canonicalCreated(event)
    return event
  })
  const statusMaps: StatusMaps = { ...(preset.statusMaps ?? {}) }
  for (const event of events) {
    if (!statusBearing.has(event.entityType) || event.constants?.['status'] !== 'created') continue
    statusMaps[event.entityType] = {
      ...(statusMaps[event.entityType] ?? {}),
      created: 'created',
    }
  }
  if (preset.id === 'altegio') {
    return {
      ...preset,
      events,
      statusMaps,
      reads: L(
        'Новые записи клиентов и стоимость услуг.',
        'New customer appointments and service value.',
      ),
      notes: L(
        'Текущий маршрут Albato подтверждён для события «Получена запись». Изменения уже существующей записи не заявляются как отдельный поддерживаемый поток.',
        'The current Albato route is verified for the “Appointment received” event. Changes to an existing appointment are not advertised as a separate supported stream.',
      ),
    }
  }
  return { ...preset, events, statusMaps }
}

function hardenPreset(preset: Preset): Preset {
  if (preset.method === 'integrator') return hardenIntegrator(preset)
  if (preset.method === 'native' && preset.id === 'generic_webhook') {
    const native = preset as NativePreset
    return {
      ...native,
      fields: [genericTypesField, genericFlowField],
      notes: L(
        'AERA выдаёт URL и одноразово показывает X-AERA-Token. Выберите только реально отправляемые типы данных; это определяет capabilities и доступность метрик.',
        'AERA issues a URL and shows X-AERA-Token once. Select only the data types actually sent; this determines capabilities and metric availability.',
      ),
    }
  }
  return preset
}

/** Required-provider declarations after applying product runtime invariants. */
export const DEPLOYABLE_REQUIRED_PRESETS: readonly Preset[] = REQUIRED_PRESETS.map(hardenPreset)
