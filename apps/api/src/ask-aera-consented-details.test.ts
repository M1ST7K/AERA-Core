import { describe, expect, it } from 'vitest'
import {
  askConsentedRecordDetailQuestion,
  renderConsentedFieldValue,
} from './ask-aera-consented-details'

describe('Ask first-party owner-consented record questions', () => {
  it('recognizes exact AERA record/source identity and an explicit payment amount', () => {
    expect(askConsentedRecordDetailQuestion(
      'Покажи сумму платежа записи rec_valid из источника conn_test',
    )).toEqual({
      connectionId: 'conn_test', recordId: 'rec_valid',
      canonicalType: 'payment', fields: ['amount'],
    })
    expect(askConsentedRecordDetailQuestion(
      'Покажи сумму заказа записи rec_12 из источника conn_abc',
    )).toEqual({
      connectionId: 'conn_abc', recordId: 'rec_12',
      canonicalType: 'order', fields: ['expectedValue'],
    })
    expect(askConsentedRecordDetailQuestion(
      'Покажи статус клиента записи rec_12 из интеграции conn_abc',
    )).toEqual({
      connectionId: 'conn_abc', recordId: 'rec_12',
      canonicalType: 'customer', fields: ['nativeStatus'],
    })
    expect(askConsentedRecordDetailQuestion(
      'Покажи клики и расходы рекламы записи rec_12 из источника conn_abc',
    )).toEqual({
      connectionId: 'conn_abc', recordId: 'rec_12',
      canonicalType: 'marketing_performance', fields: ['spend', 'clicks'],
    })
  })

  it('does not infer a type or field from source and record IDs', () => {
    expect(askConsentedRecordDetailQuestion(
      'Покажи сумму записи rec_payment из источника source_order',
    )).toBeNull()
    expect(askConsentedRecordDetailQuestion(
      'Покажи запись rec_name из источника source_payment',
    )).toBeNull()
    expect(askConsentedRecordDetailQuestion(
      'Покажи сумму платежа записи rec_valid',
    )).toBeNull()
    expect(askConsentedRecordDetailQuestion(
      'Покажи все платежи из источника conn_test',
    )).toBeNull()
    expect(askConsentedRecordDetailQuestion(
      'Покажи выручку и лучшие товары за сегодня',
    )).toBeNull()
    expect(askConsentedRecordDetailQuestion(
      'Покажи полную запись клиента rec_valid из источника conn_test',
    )).toBeNull()
    expect(askConsentedRecordDetailQuestion(
      'Покажи SQL таблицу платежей',
    )).toBeNull()
    expect(askConsentedRecordDetailQuestion(
      'Покажи сумму платежа записи https://provider.test/123 из источника conn_1',
    )).toBeNull()
  })

  it('renders only accepted scalar facts and never invents upstream paid revenue', () => {
    expect(renderConsentedFieldValue('amount',
      { amountMinor: 15900, currency: 'RUB' }, 'ru'))
      .toBe('15900 RUB (в минимальных единицах)')
    expect(renderConsentedFieldValue('expectedValue',
      { amountMinor: 15900, currency: 'RUB' }, 'en'))
      .toBe('15900 RUB (minor units)')
    expect(renderConsentedFieldValue('amount',
      { amountMinor: 15.25, currency: 'RUB' }, 'ru'))
      .toBe('нет сведений')
    expect(renderConsentedFieldValue('amount',
      { amountMinor: 100, currency: 'SECRET_STRING' }, 'ru'))
      .toBe('нет сведений')
    expect(renderConsentedFieldValue('funnelStage', {
      stageId: 'stage_1', raw: 'PRIVATE_DATA',
    }, 'ru')).toBe('stage_1')
    expect(renderConsentedFieldValue('nativeStatus', null, 'ru'))
      .toBe('нет сведений')
    expect(renderConsentedFieldValue('nativeStatus', { token: 'PRIVATE' }, 'ru'))
      .toBe('нет сведений')
  })
})
