/** User-selected minimum spacing between recurring data-quality warnings. */
export const DATA_ALERT_INTERVAL_MINUTES = [10, 30, 60, 180, 360, 720, 1440] as const

export type DataAlertIntervalMinutes = (typeof DATA_ALERT_INTERVAL_MINUTES)[number]

export function isDataAlertIntervalMinutes(value: unknown): value is DataAlertIntervalMinutes {
  return typeof value === 'number' && DATA_ALERT_INTERVAL_MINUTES.some((option) => option === value)
}

export function dataAlertInterval(minutes: number | undefined): DataAlertIntervalMinutes {
  return isDataAlertIntervalMinutes(minutes) ? minutes : 10
}

/** Never send more than once per selected interval, even when problem IDs churn. */
export function isDataAlertDue(
  lastAttemptAt: string | null | undefined,
  minutes: number | undefined,
  at: Date,
): boolean {
  if (!lastAttemptAt) return true
  const previous = Date.parse(lastAttemptAt)
  return !Number.isFinite(previous) || at.getTime() - previous >= dataAlertInterval(minutes) * 60_000
}

export function dataAlertIntervalLabel(minutes: DataAlertIntervalMinutes, lang: 'ru' | 'en'): string {
  if (minutes < 60) return lang === 'ru' ? `${minutes} мин` : `${minutes} min`
  const hours = minutes / 60
  if (hours === 24) return lang === 'ru' ? '24 часа' : '24 hours'
  return lang === 'ru' ? `${hours} ч` : `${hours} h`
}
