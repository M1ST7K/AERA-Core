import { catalogSummary } from './compile'
import { GLOBAL_PRESETS } from './global'
import { GLOBAL_INTEGRATOR_PRESETS, RU_INTEGRATOR_PRESETS } from './integrators'
import { DEPLOYABLE_REQUIRED_PRESETS } from './required-runtime'
import { RU_PRESETS } from './ru'
import type { Preset } from './types'

export * from './types'
export * from './compile'
export * from './oauth-context'
export * from './google-analytics'
export * from './required-integrations'
export * from './required-runtime'

/** The full catalog, in display order. */
export const PRESETS: readonly Preset[] = [
  ...RU_PRESETS,
  ...DEPLOYABLE_REQUIRED_PRESETS,
  ...RU_INTEGRATOR_PRESETS,
  ...GLOBAL_PRESETS,
  ...GLOBAL_INTEGRATOR_PRESETS,
]

const BY_ID = new Map(PRESETS.map((p) => [p.id, p]))

export function presetById(id: string): Preset | undefined {
  return BY_ID.get(id)
}

/** JSON-serializable summary rendered by the website (docs/integrations/catalog.json). */
export function presetCatalog() {
  return { version: 1, presets: catalogSummary(PRESETS) }
}
