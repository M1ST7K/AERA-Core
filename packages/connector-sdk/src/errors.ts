import { isRetryableCode, type ErrorCode } from '@aera/domain'

export class ConnectorError extends Error {
  readonly code: ErrorCode
  readonly retryable: boolean
  /** Seconds, from provider Retry-After when available. */
  readonly retryAfterSeconds: number | undefined

  constructor(code: ErrorCode, message: string, options: { retryAfterSeconds?: number } = {}) {
    super(message)
    this.name = 'ConnectorError'
    this.code = code
    this.retryable = isRetryableCode(code)
    this.retryAfterSeconds = options.retryAfterSeconds
  }
}

export function isConnectorError(error: unknown): error is ConnectorError {
  return error instanceof ConnectorError
}

export type BackoffOptions = {
  baseMs?: number
  maxMs?: number
  random?: () => number
}

/** Exponential backoff with full jitter (blueprint §62). */
export function computeBackoffMs(attempt: number, options: BackoffOptions = {}): number {
  const base = options.baseMs ?? 1_000
  const max = options.maxMs ?? 5 * 60_000
  const random = options.random ?? Math.random
  const ceiling = Math.min(max, base * 2 ** Math.max(0, attempt - 1))
  return Math.round(random() * ceiling)
}

export type RetryDecision =
  | { action: 'retry'; delayMs: number }
  | { action: 'dead_letter'; reason: string }
  | { action: 'fail'; reason: string }

export function decideRetry(
  error: unknown,
  attempt: number,
  maxAttempts: number,
  options: BackoffOptions = {},
): RetryDecision {
  if (!isConnectorError(error)) {
    return attempt >= maxAttempts
      ? { action: 'dead_letter', reason: 'unexpected error exhausted retries' }
      : { action: 'retry', delayMs: computeBackoffMs(attempt, options) }
  }
  if (!error.retryable) return { action: 'fail', reason: error.code }
  if (attempt >= maxAttempts) return { action: 'dead_letter', reason: error.code }
  const providerDelay = error.retryAfterSeconds ? error.retryAfterSeconds * 1_000 : 0
  return { action: 'retry', delayMs: Math.max(providerDelay, computeBackoffMs(attempt, options)) }
}
