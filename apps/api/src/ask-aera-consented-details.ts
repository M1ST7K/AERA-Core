import { ASK_CANONICAL_FIELD_TYPES, type AskCanonicalField, type CanonicalType } from '@aera/domain'
import type { AskFieldInspectArgs } from './ask-aera-field-read'

/**
 * Natural-language bridge for a FIRST-PARTY, individually owner-consented
 * canonical record. A prompt cannot choose a SQL predicate, field name,
 * provider path, cross-workspace source, or new consent.
 *
 * Both source ID and canonical record ID must be explicit. The user must name
 * a supported canonical entity type and a concrete field intent. No heuristic
 * source matching, PII search, inferred revenue or implicit "all fields".
 */
const TYPES: ReadonlyArray<{ type: CanonicalType; match: RegExp }> = [
  { type: 'payment', match: /плат[её]ж|payment/iu },
  { type: 'order', match: /заказ|order/iu },
  { type: 'opportunity', match: /сделк|opportunit|deal/iu },
  { type: 'booking', match: /брон|booking/iu },
  { type: 'customer', match: /клиент|customer|client/iu },
  { type: 'lead', match: /лид|lead/iu },
  { type: 'product_or_service', match: /товар|продукт|услуг|product|service/iu },
  { type: 'external_task', match: /задач|task/iu },
  { type: 'staff_member', match: /сотрудник|staff|employee/iu },
  { type: 'location', match: /склад|локаци|точк|location|store/iu },
  { type: 'web_session', match: /визит|сесси|web.session|visit/iu },
  { type: 'marketing_performance', match: /реклам|маркетинг|marketing|campaign/iu },
  { type: 'communication', match: /сообщен|письм|коммуникаци|communication|message/iu },
]

type FieldIntent = { match: RegExp; fields: readonly AskCanonicalField[] }
const FIELD_INTENTS: readonly FieldIntent[] = [
  {
    match: /сумм|amount|стоимост|value|цен[аеыу]/iu,
    fields: ['amount', 'expectedValue', 'conversionValue'],
  },
  { match: /статус|состоян|native.status/iu, fields: ['nativeStatus'] },
  { match: /назван|наименован|имя|label|name/iu, fields: ['displayLabel', 'campaignName'] },
  { match: /подтвержд|confirmed/iu, fields: ['confirmed'] },
  { match: /направлен|возврат|direction|refund/iu, fields: ['direction'] },
  { match: /расход|затрат|spend/iu, fields: ['spend'] },
  { match: /клик|clicks?/iu, fields: ['clicks'] },
  { match: /показ|impressions?/iu, fields: ['impressions'] },
  { match: /конверси|conversions?/iu, fields: ['conversions'] },
  { match: /сеанс|визит|sessions?/iu, fields: ['sessions'] },
  { match: /просмотр|views?/iu, fields: ['views'] },
  { match: /событ|event.count/iu, fields: ['eventCount'] },
  { match: /тип события|event.type/iu, fields: ['eventType'] },
  { match: /кампани|campaign.name/iu, fields: ['campaignName'] },
  { match: /канал|channel/iu, fields: ['channel'] },
  { match: /входящ|исходящ|incoming|outgoing/iu, fields: ['messageDirection'] },
]

const RECORD = /(?:запис[ьи]|record)\s+([A-Za-z0-9_-]{1,256})(?=$|[\s,;!?])/iu
const CONNECTION = /(?:источник[а]?|интеграци[иия]|source)\s+([A-Za-z0-9_-]{1,128})(?=$|[\s,;!?])/iu

export function askConsentedRecordDetailQuestion(message: string): AskFieldInspectArgs | null {
  if (
    message.length > 500 ||
    !/(?:покажи|расскажи|сколько|каков|какой|что|данные|детал|сумм|статус|show|what|amount|status|details)/iu.test(
      message,
    )
  )
    return null
  const recordMatch = RECORD.exec(message)
  const sourceMatch = CONNECTION.exec(message)
  const recordId = recordMatch?.[1]
  const connectionId = sourceMatch?.[1]
  if (!recordId || !connectionId || !recordMatch || !sourceMatch) return null
  // Never infer an entity type or requested field from attacker-controlled IDs
  // such as source_payment or record_name. Require actual question words.
  const parts = message.split('')
  for (const match of [recordMatch, sourceMatch]) {
    const start = match.index + match[0].lastIndexOf(match[1]!)
    for (let i = start; i < start + match[1]!.length; i++) parts[i] = ' '
  }
  const words = parts.join('')
  const type = TYPES.find((entry) => entry.match.test(words))?.type
  if (!type) return null
  const fields = new Set<AskCanonicalField>()
  for (const intent of FIELD_INTENTS)
    if (intent.match.test(words))
      for (const field of intent.fields)
        if ((ASK_CANONICAL_FIELD_TYPES[field] as readonly string[]).includes(type))
          fields.add(field)
  // For an order, its normalized expected value is NOT a paid amount.
  // For a payment, its normalized amount is NOT verified paid revenue.
  // Never silently infer a successful payment from the word "payment".
  if (fields.size === 0) return null
  return {
    connectionId,
    canonicalType: type,
    recordId,
    fields: [...fields],
  }
}

export function renderConsentedFieldValue(
  field: AskCanonicalField,
  value: unknown,
  locale: 'ru' | 'en',
): string {
  if (value === null || value === undefined) return locale === 'ru' ? 'нет сведений' : 'unavailable'
  if (typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    if (
      typeof obj['amountMinor'] === 'number' &&
      Number.isSafeInteger(obj['amountMinor']) &&
      typeof obj['currency'] === 'string' &&
      /^[A-Z]{3}$/.test(obj['currency'])
    )
      return (
        obj['amountMinor'] +
        ' ' +
        obj['currency'] +
        (locale === 'ru' ? ' (в минимальных единицах)' : ' (minor units)')
      )
    // Stage is strictly shaped by the server's independent output projection;
    // use only a bounded stage ID here, never stringify a nested object.
    if (
      field === 'funnelStage' &&
      typeof obj['stageId'] === 'string' &&
      /^[A-Za-z0-9_-]{1,200}$/.test(obj['stageId'])
    )
      return obj['stageId']
    return locale === 'ru' ? 'нет сведений' : 'unavailable'
  }
  if (typeof value === 'string' && value.length <= 200) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return String(value)
  return locale === 'ru' ? 'нет сведений' : 'unavailable'
}
