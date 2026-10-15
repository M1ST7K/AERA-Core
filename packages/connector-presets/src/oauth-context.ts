import type { FieldValues, ApiPreset, PresetField } from './types'
import { compileOAuthPreset, PresetError, type CompiledApiPreset } from './compile'

const CONTEXT_LABEL = { ru: 'Контекст OAuth', en: 'OAuth context' }

/**
 * Compiles an OAuth preset with values that were learned server-side during the OAuth flow.
 * Callback/token-response context is never accepted from the customer's `/start` values. The
 * synthetic fields exist only for the duration of compilation so the ordinary preset validator
 * still owns the final REST configuration validation.
 */
export function compileOAuthPresetWithContext(
  preset: ApiPreset,
  raw: unknown,
  context: FieldValues = {},
): CompiledApiPreset {
  const input = {
    ...((raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<
      string,
      unknown
    >),
  }
  const fields = [...preset.fields]
  const known = new Map(fields.map((field) => [field.key, field]))

  for (const [key, value] of Object.entries(context)) {
    const existing = known.get(key)
    if (existing?.secret) throw new PresetError({ [key]: 'OAUTH_CONTEXT_CONFLICT' })
    if (!existing) {
      const field: PresetField = {
        key,
        label: CONTEXT_LABEL,
        help: CONTEXT_LABEL,
      }
      fields.push(field)
      known.set(key, field)
    }
    input[key] = value
  }

  return compileOAuthPreset({ ...preset, fields }, input)
}
