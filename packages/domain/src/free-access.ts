export const FREE_AI_REQUEST_LIMIT = 15

/**
 * Free Revenue Control AI usage is lifetime-scoped, not a trial or calendar-month allowance.
 * A fixed half-open metering window lets the existing durable usage table enforce it atomically
 * without a schema migration. Paid subscriptions continue to use their own monthly windows.
 */
export const FREE_AI_USAGE_PERIOD = {
  start: '1970-01-01T00:00:00.000Z',
  end: '9999-12-31T23:59:59.999Z',
} as const
