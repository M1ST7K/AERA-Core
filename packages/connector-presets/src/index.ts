import { catalogSummary } from './compile'
import { GLOBAL_PRESETS } from './global'
import { GLOBAL_INTEGRATOR_PRESETS, RU_INTEGRATOR_PRESETS } from './integrators'
import { withGoogleAnalyticsInsights } from './google-analytics-insights'
import { GOOGLE_ANALYTICS_SETUP_NOTES } from './google-analytics'
import { withReleaseCompatibility } from './release-compat'
import { DEPLOYABLE_REQUIRED_PRESETS } from './required-runtime'
import { RU_PRESETS } from './ru'
import type { Preset } from './types'

export * from './types'
export * from './compile'
export * from './oauth-context'
export * from './google-analytics'
export * from './google-analytics-insights'
export * from './required-integrations'
export * from './required-runtime'
export * from './manifest'
export * from './moysklad-read'

const ruPresets = RU_PRESETS.map(withReleaseCompatibility)
const globalPresets = GLOBAL_PRESETS.map((preset) =>
  preset.id === 'google-analytics'
    ? withGoogleAnalyticsInsights({ ...preset, notes: GOOGLE_ANALYTICS_SETUP_NOTES })
    : preset,
)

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
