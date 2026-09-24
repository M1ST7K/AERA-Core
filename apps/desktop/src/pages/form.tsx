import { useI18n } from '@aera/ui'
import type { ReactNode } from 'react'

/** A validation code from the API, rendered next to the field it belongs to. */
export function FieldError({ code }: { code: string | undefined }) {
  const { t } = useI18n()
  if (!code) return null
  const key = `field.${code.split(':')[0]}`
  const text = t(key)
  return (
    <span className="field-error" role="alert">
      {text === key ? code : text}
    </span>
  )
}

export function Field({
  label,
  error,
  hint,
  children,
}: {
  label: string
  error?: string | undefined
  hint?: string | undefined
  children: ReactNode
}) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <span className="hint">{hint}</span>}
      <FieldError code={error} />
    </label>
  )
}
