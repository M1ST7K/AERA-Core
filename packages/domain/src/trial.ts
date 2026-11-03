/** Canonical calendar trial: 7 × 24 hours UTC from successful registration, not a civil date. */
export const TRIAL_DURATION_MS = 7 * 24 * 60 * 60 * 1000

export type RegistrationTrialClock = {
  startedAt: string
  endsAt: string
}

export type RegistrationTrialProjection = RegistrationTrialClock & {
  remainingMs: number
  resetsOnReconnect: false
}

export function registrationTrialEndsAt(startedAt: Date): Date {
  return new Date(startedAt.getTime() + TRIAL_DURATION_MS)
}

function parsedInstant(value: string): number | null {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function isRegistrationTrialClock(
  value:
    | { startedAt?: string | null | undefined; endsAt?: string | null | undefined }
    | null
    | undefined,
): value is RegistrationTrialClock {
  if (!value?.startedAt || !value.endsAt) return false
  const start = parsedInstant(value.startedAt)
  const end = parsedInstant(value.endsAt)
  return start !== null && end !== null && end === start + TRIAL_DURATION_MS
}

export function projectRegistrationTrial(
  clock: RegistrationTrialClock,
  now: Date,
): RegistrationTrialProjection {
  const end = parsedInstant(clock.endsAt) ?? 0
  const nowMs = Number.isFinite(now.getTime()) ? now.getTime() : end
  return {
    startedAt: new Date(clock.startedAt).toISOString(),
    endsAt: new Date(clock.endsAt).toISOString(),
    remainingMs: Math.max(0, end - nowMs),
    resetsOnReconnect: false,
  }
}
