export function accessModeMessageKey(mode: string): string {
  switch (mode) {
    case 'FULL':
    case 'READ_ONLY':
    case 'BLOCKED':
      return `settings.access.${mode}`
    default:
      return 'settings.access.UNKNOWN'
  }
}

export function accessSourceMessageKey(source: string): string {
  switch (source) {
    case 'PAID_SUBSCRIPTION':
    case 'TRIAL_GRANT':
    case 'NONE':
      return `settings.accessSource.${source}`
    default:
      return 'settings.accessSource.UNKNOWN'
  }
}

export function subscriptionStatusMessageKey(status: string | null): string {
  if (status === null) return 'settings.subscription.NONE'
  switch (status) {
    case 'NONE':
    case 'TRIALING':
    case 'ACTIVE':
    case 'PAST_DUE':
    case 'GRACE_PERIOD':
    case 'CANCELED':
    case 'EXPIRED':
      return `settings.subscription.${status}`
    default:
      return 'settings.subscription.UNKNOWN'
  }
}

export function formatCommercialDate(iso: string | null, locale = 'ru-RU'): string | null {
  if (!iso) return null
  const timestamp = Date.parse(iso)
  if (!Number.isFinite(timestamp)) return null
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(timestamp))
}
