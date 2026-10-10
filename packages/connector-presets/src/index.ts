import { catalogSummary } from './compile'
import { GLOBAL_PRESETS } from './global'
import { RU_PRESETS } from './ru'
import type { Preset } from './types'

export * from './types'
export * from './compile'

/** The full catalog, in display order. */
export const PRESETS: readonly Preset[] = [...RU_PRESETS, ...GLOBAL_PRESETS]

const BY_ID = new Map(PRESETS.map((p) => [p.id, p]))

export function presetById(id: string): Preset | undefined {
  return BY_ID.get(id)
}

/** JSON-serializable summary rendered by the website (docs/integrations/catalog.json). */
export function presetCatalog() {
  return { version: 1, presets: catalogSummary(PRESETS) }
}
