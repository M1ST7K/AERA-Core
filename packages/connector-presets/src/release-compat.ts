import type { Preset } from './types'

/**
 * Release-compatibility corrections that must be applied before a catalog preset is exposed.
 * Keep these small and provider-documented; they are not a second connector implementation.
 */
export function withReleaseCompatibility(preset: Preset): Preset {
  if (preset.id !== 'retailcrm' || preset.method !== 'api') return preset

  return {
    ...preset,
    docsUrl: 'https://docs.retailcrm.ru/developers/api/api-methods-v5/',
    build: (values) => ({
      ...preset.build(values),
      // RetailCRM API v5 documents the API key as the `apiKey` request parameter. The generic
      // REST connector inserts this vault-backed secret at request time and never persists it in
      // the connection config or logs.
      auth: { kind: 'query_param', paramName: 'apiKey' },
    }),
  }
}
