import {
  GOOGLE_ANALYTICS_OAUTH_SCOPE,
  GOOGLE_ANALYTICS_PRESET_ID,
  GOOGLE_ANALYTICS_PROVIDER_ID,
  presetById,
} from '@aera/connector-presets'
import { oauthProviderSpec } from '@aera/integration-runtime'
import { describe, expect, it } from 'vitest'

describe('Google Analytics connector contract', () => {
  it('keeps provider id, preset id and read-only OAuth scope aligned', () => {
    expect(GOOGLE_ANALYTICS_PROVIDER_ID).toBe(GOOGLE_ANALYTICS_PRESET_ID)
    expect(oauthProviderSpec(GOOGLE_ANALYTICS_PROVIDER_ID).scope).toBe(GOOGLE_ANALYTICS_OAUTH_SCOPE)
    const preset = presetById(GOOGLE_ANALYTICS_PRESET_ID)
    expect(preset?.id).toBe(GOOGLE_ANALYTICS_PRESET_ID)
    expect(preset?.method).toBe('api')
    expect(preset?.method === 'api' ? preset.oauth?.client : undefined).toBe(
      GOOGLE_ANALYTICS_PROVIDER_ID,
    )
    expect(preset?.fields.some((field) => field.key === 'propertyId')).toBe(true)
  })
})
