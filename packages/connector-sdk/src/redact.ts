const SECRET_KEY_PATTERN =
  /(authorization|token|secret|password|api[-_]?key|refresh|credential|cookie|signature)/i

export const REDACTED = '[REDACTED]'

/** Deep-redacts secret-looking keys before anything reaches logs (blueprint §58, §60). */
export function redactSecrets<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v)) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        SECRET_KEY_PATTERN.test(k) ? REDACTED : redactSecrets(v),
      ]),
    ) as T
  }
  return value
}
