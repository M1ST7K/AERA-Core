import { catalogSummary } from './compile'
import { GLOBAL_PRESETS } from './global'
import { GLOBAL_INTEGRATOR_PRESETS, RU_INTEGRATOR_PRESETS } from './integrators'
import { withGoogleAnalyticsInsights } from './google-analytics-insights'
import { GOOGLE_ANALYTICS_SETUP_NOTES } from './google-analytics'
import { DEPLOYABLE_REQUIRED_PRESETS } from './required-runtime'
import { RU_PRESETS } from './ru'
import type { ApiPreset, Preset } from './types'

export * from './types'
export * from './compile'
export * from './oauth-context'
export * from './google-analytics'
export * from './google-analytics-insights'
export * from './required-integrations'
export * from './required-runtime'

const globalPresets = GLOBAL_PRESETS.map((preset) =>
  preset.id === 'google-analytics'
    ? withGoogleAnalyticsInsights({ ...preset, notes: GOOGLE_ANALYTICS_SETUP_NOTES })
    : preset,
)

/**
 * ТЗ 6: Bitrix24 exposes PHONE as a multifield on contacts and leads. Keep the first number as a
 * provider-local cross reference so call follow-up can match it without introducing a new PII
 * column in the canonical schema. The value never becomes an identity-graph identifier and is
 * only normalized inside the follow-up matcher.
 */
function withBitrixCallPhoneEvidence(preset: Preset): Preset {
  if (preset.id !== 'bitrix24' || preset.method !== 'api') return preset
  const api = preset as ApiPreset
  return {
    ...api,
    build(values) {
      const template = api.build(values)
      return {
        ...template,
        resources: template.resources.map((resource) => {
          const key = resource['key']
          if (key !== 'contacts' && key !== 'leads') return resource
          return {
            ...resource,
            query: {
              ...((resource['query'] as Record<string, string> | undefined) ?? {}),
              'select[0]': 'ID',
              'select[1]': 'NAME',
              'select[2]': 'PHONE',
              'select[3]': 'DATE_CREATE',
              'select[4]': 'DATE_MODIFY',
              ...(key === 'leads'
                ? {
                    'select[5]': 'STATUS_ID',
                    'select[6]': 'CONTACT_ID',
                  }
                : {}),
            },
          }
        }),
        fieldMaps: {
          ...template.fieldMaps,
          contacts: {
            ...template.fieldMaps['contacts'],
            crossReferences: [
              ...(template.fieldMaps['contacts']?.crossReferences ?? []),
              { field: 'contact_phone', path: 'PHONE.0.VALUE' },
            ],
          },
          leads: {
            ...template.fieldMaps['leads'],
            crossReferences: [
              ...(template.fieldMaps['leads']?.crossReferences ?? []),
              { field: 'contact_phone', path: 'PHONE.0.VALUE' },
            ],
          },
        },
      }
    },
  }
}

const ruPresets = RU_PRESETS.map(withBitrixCallPhoneEvidence)

/** The full catalog, in display order. */
export const PRESETS: readonly Preset[] = [
  ...ruPresets,
  ...DEPLOYABLE_REQUIRED_PRESETS,
  ...RU_INTEGRATOR_PRESETS,
  ...globalPresets,
  ...GLOBAL_INTEGRATOR_PRESETS,
]

const BY_ID = new Map(PRESETS.map((p) => [p.id, p]))

export function presetById(id: string): Preset | undefined {
  return BY_ID.get(id)
}

/** JSON-serializable summary rendered by the website (docs/integrations/catalog.json). */
export function presetCatalog() {
  return {
    version: 1,
    presets: catalogSummary(PRESETS).map((preset) =>
      preset.id === 'google-analytics'
        ? { ...preset, notes: GOOGLE_ANALYTICS_SETUP_NOTES }
        : preset,
    ),
  }
}
