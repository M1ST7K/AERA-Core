import { randomBytes } from 'node:crypto'
import { AuthError, type AuthStore, type PasswordResetChallenge } from './types'
import { hashPassword } from './password'
import { hashToken, normalizeEmail, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from './service'

const MINUTE = 60_000
export const DEFAULT_PASSWORD_RESET_TTL_MS = 30 * MINUTE

export type PasswordResetEmail = {
  email: string
  displayName: string
  token: string
  expiresAt: string
}

export interface PasswordResetMailer {
  sendPasswordReset(input: PasswordResetEmail): Promise<void>
}

export type PasswordRecoveryOptions = {
  now?: () => Date
  ttlMs?: number
  mailer?: PasswordResetMailer
}

/**
 * Starts recovery without revealing whether the email exists. A new request replaces the older
 * token for the same account. Delivery failures intentionally have the same public behavior as an
 * unknown address; callers should always return an accepted response.
 */
export async function requestPasswordReset(
  store: AuthStore,
  email: string,
  options: PasswordRecoveryOptions = {},
): Promise<void> {
  const normalized = normalizeEmail(email)
  if (normalized.length > 254) return
  const user = await store.findUserByEmail(normalized)
  if (!user || user.disabledAt) return

  const at = options.now?.() ?? new Date()
  const token = `apr_${randomBytes(32).toString('base64url')}`
  const challenge: PasswordResetChallenge = {
    userId: user.id,
    tokenHash: hashToken(token),
    createdAt: at.toISOString(),
    expiresAt: new Date(
      at.getTime() + (options.ttlMs ?? DEFAULT_PASSWORD_RESET_TTL_MS),
    ).toISOString(),
  }
  await store.putPasswordResetChallenge(challenge)

  if (!options.mailer) return
  try {
    await options.mailer.sendPasswordReset({
      email: user.email,
      displayName: user.displayName,
      token,
      expiresAt: challenge.expiresAt,
    })
  } catch {
    // Deliberately swallowed: provider availability must not become an account-enumeration oracle.
  }
}

/** Consumes a one-time recovery token and atomically invalidates every existing session. */
export async function confirmPasswordReset(
  store: AuthStore,
  input: { token: string; password: string },
  options: { now?: () => Date } = {},
): Promise<void> {
  if (!/^apr_[A-Za-z0-9_-]{40,64}$/.test(input.token)) throw new AuthError('PASSWORD_RESET_INVALID')
  if (input.password.length < PASSWORD_MIN_LENGTH || input.password.length > PASSWORD_MAX_LENGTH)
    throw new AuthError('WEAK_PASSWORD')

  const passwordHash = await hashPassword(input.password)
  const user = await store.resetPasswordWithChallenge(
    hashToken(input.token),
    passwordHash,
    (options.now?.() ?? new Date()).toISOString(),
  )
  if (!user) throw new AuthError('PASSWORD_RESET_INVALID')
}
