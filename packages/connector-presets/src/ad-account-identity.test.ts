import { describe, expect, it } from 'vitest'
import { compileOAuthPreset } from './compile'
import { presetById } from './index'

const spendMap = (id: string, values: Record<string, string>) => {
  const compiled = compileOAuthPreset(presetById(id)!, { currency: 'RUB', ...values })
  return Object.values(compiled.fieldMaps)[0]!
}

describe('ad spend identity for CAC', () => {
  it('maps the provider account id, never the display name', () => {
    expect(spendMap('google-ads', { customerId: '123-456-7890' }).adAccountId).toEqual({
      fixed: '1234567890',
    })
    expect(spendMap('meta-ads', { adAccountId: 'act_998877' }).adAccountId).toEqual({
      fixed: '998877',
    })
    expect(spendMap('vk-ads', {}).adAccountId).toEqual({ path: 'user_id' })
    expect(spendMap('yandex-direct', { clientLogin: 'agency-client' }).adAccountId).toEqual({
      fixed: 'agency-client',
    })
    expect(spendMap('yandex-direct', {}).adAccountId).toBeUndefined()
  })

  it('declares the spend channel only from the utm values the customer entered', () => {
    expect(spendMap('vk-ads', {}).utm).toBeUndefined()
    expect(
      spendMap('vk-ads', { utmSource: 'vk', utmMedium: 'cpc', utmCampaign: 'id' }).utm,
    ).toEqual({ campaign: { path: 'id' }, source: { fixed: 'vk' }, medium: { fixed: 'cpc' } })
    expect(spendMap('vk-ads', { utmMedium: 'cpc' }).utm).toBeUndefined()
    expect(() => spendMap('vk-ads', { utmSource: 'vk ads' })).toThrow()
  })
})
