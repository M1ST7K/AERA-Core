import { describe, expect, it } from 'vitest'
import type { CanonicalRecord } from '@aera/domain'
import type { ResolvedPayment } from './resolve'
import { buildMarketingCampaignEvidence } from './marketing'

const PERIOD = { from: '2026-10-01T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z' }

function record(
  id: string,
  canonicalType: CanonicalRecord['canonicalType'],
  attributes: CanonicalRecord['attributes'],
  occurredAt = '2026-10-10T12:00:00.000Z',
): CanonicalRecord {
  return {
    id,
    workspaceId: 'ws-1',
    connectionId: canonicalType === 'marketing_performance' ? 'ads-1' : 'crm-1',
    canonicalType,
    source: { providerEntityType: canonicalType, providerEntityId: id },
    mappingVersion: 1,
    attributes,
    relations: {},
    identifiers: [],
    crossReferences: [],
    presentFields: [],
    occurredAt,
    updatedAt: occurredAt,
    deleted: false,
    provenance: { provider: 'test', connectorVersion: '1' },
  }
}

function spend(
  id: string,
  campaignId: string,
  options: {
    campaign?: string
    source?: string
    amount?: number
    currency?: string
    occurredAt?: string
  } = {},
): CanonicalRecord {
  return record(
    id,
    'marketing_performance',
    {
      campaignId,
      campaignName: `Campaign ${campaignId}`,
      spend: { amountMinor: options.amount ?? 1_000, currency: options.currency ?? 'RUB' },
      impressions: 100,
      clicks: 10,
      ...(options.campaign || options.source
        ? {
            utm: {
              ...(options.campaign ? { campaign: options.campaign } : {}),
              ...(options.source ? { source: options.source } : {}),
            },
          }
        : {}),
    },
    options.occurredAt,
  )
}

function session(id: string, campaign: string, source = 'yandex'): CanonicalRecord {
  return record(id, 'web_session', { utm: { campaign, source } })
}

function payment(id: string, sessionId: string, amountBase: number): ResolvedPayment {
  return {
    record: record(id, 'payment', {}),
    clusterId: 'cluster-1',
    amountBase,
    attribution: {
      subjectId: 'cluster-1',
      attributionClass: 'ATTRIBUTED_IDENTIFIER_LINK',
      channel: { key: 'yandex / cpc', source: 'yandex', medium: 'cpc' },
      sessionId,
      method: 'click_id',
      evidence: [`click_id:${sessionId}`],
    },
  }
}

describe('buildMarketingCampaignEvidence', () => {
  it('attributes verified revenue only through a deterministic declared UTM', () => {
    const s = session('session-1', 'october-sale')
    const rows = buildMarketingCampaignEvidence({
      records: [spend('spend-1', 'c-1', { campaign: ' October-Sale ', source: 'Yandex' }), s],
      payments: [payment('payment-1', s.id, 4_000)],
      period: PERIOD,
      baseCurrency: 'RUB',
    })

    expect(rows).toEqual([
      expect.objectContaining({
        campaignId: 'c-1',
        utmCampaign: 'october-sale',
        utmSource: 'yandex',
        attributionStatus: 'DETERMINISTIC',
        spend: 1_000,
        attributedRevenue: 4_000,
        romi: 3,
        calculationVersion: 1,
      }),
    ])
  })

  it('preserves a proved zero revenue separately from unavailable attribution', () => {
    const deterministic = buildMarketingCampaignEvidence({
      records: [spend('spend-1', 'c-1', { campaign: 'known' })],
      payments: [],
      period: PERIOD,
      baseCurrency: 'RUB',
    })[0]
    const unavailable = buildMarketingCampaignEvidence({
      records: [spend('spend-2', 'c-2')],
      payments: [],
      period: PERIOD,
      baseCurrency: 'RUB',
    })[0]

    expect(deterministic).toMatchObject({
      attributionStatus: 'DETERMINISTIC',
      attributedRevenue: 0,
      romi: -1,
    })
    expect(unavailable).toMatchObject({
      attributionStatus: 'UTM_MISSING',
      attributedRevenue: null,
      romi: null,
    })
  })

  it('fails closed when two campaigns claim the same utm_campaign', () => {
    const rows = buildMarketingCampaignEvidence({
      records: [
        spend('spend-1', 'c-1', { campaign: 'shared' }),
        spend('spend-2', 'c-2', { campaign: 'shared' }),
      ],
      payments: [],
      period: PERIOD,
      baseCurrency: 'RUB',
    })

    expect(rows).toHaveLength(2)
    expect(rows.every((row) => row.attributionStatus === 'UTM_AMBIGUOUS')).toBe(true)
    expect(rows.every((row) => row.attributedRevenue === null && row.romi === null)).toBe(true)
  })

  it('fails closed on intra-campaign UTM conflicts independent of storage order', () => {
    const a = spend('spend-a', 'c-1', {
      campaign: 'spring',
      occurredAt: '2026-10-01T12:00:00.000Z',
    })
    const b = spend('spend-b', 'c-1', {
      campaign: 'summer',
      occurredAt: '2026-10-02T12:00:00.000Z',
    })
    const build = (records: CanonicalRecord[]) =>
      buildMarketingCampaignEvidence({
        records,
        payments: [],
        period: PERIOD,
        baseCurrency: 'RUB',
      })

    expect(build([a, b])).toEqual(build([b, a]))
    expect(build([a, b])[0]).toMatchObject({
      campaignId: 'c-1',
      spend: 2_000,
      utmCampaign: null,
      attributionStatus: 'UTM_CONFLICT',
      attributedRevenue: null,
      romi: null,
    })
  })

  it('excludes foreign-currency spend from campaign evidence instead of converting it', () => {
    const rows = buildMarketingCampaignEvidence({
      records: [spend('spend-1', 'c-1', { campaign: 'known', currency: 'USD' })],
      payments: [],
      period: PERIOD,
      baseCurrency: 'RUB',
    })

    expect(rows).toEqual([])
  })
})
