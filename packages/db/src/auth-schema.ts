import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  bigint,
  primaryKey,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { authSessions, users } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

/** Identity-only state kept separate from tenant/business tables but included in Drizzle schema. */
export const emailVerificationState = pgTable(
  'email_verification_state',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    verifiedAt: tstz('verified_at'),
    tokenHash: text('token_hash'),
    challengeCreatedAt: tstz('challenge_created_at'),
    expiresAt: tstz('expires_at'),
  },
  (table) => [uniqueIndex('email_verification_state_token_uq').on(table.tokenHash)],
)

/** One active password-recovery challenge per account; plaintext tokens are never persisted. */
export const passwordResetState = pgTable(
  'password_reset_state',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    challengeCreatedAt: tstz('challenge_created_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
  },
  (table) => [uniqueIndex('password_reset_state_token_uq').on(table.tokenHash)],
)

/**
 * Display-only device metadata for account security screens. Kept outside auth_sessions so the
 * token table remains minimal and sessions created before migration 0013 continue to work without
 * a synthetic backfill. Cascades with the owning session and never participates in authorization.
 */
export const authSessionMetadata = pgTable('auth_session_metadata', {
  sessionId: text('session_id')
    .primaryKey()
    .references(() => authSessions.id, { onDelete: 'cascade' }),
  deviceId: text('device_id').notNull(),
  userAgent: text('user_agent').notNull(),
})

/** Per-account security preferences; a missing row means the defaults (alerts on). */
export const userSecuritySettings = pgTable('user_security_settings', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  loginAlerts: boolean('login_alerts').notNull().default(true),
  updatedAt: tstz('updated_at').notNull(),
})

/**
 * Authenticator-app (TOTP) enrolment. The shared secret is AES-256-GCM ciphertext bound to the
 * user id; recovery codes are stored only as SHA-256 hashes. enabled_at is null while pending.
 */
export const userTwoFactor = pgTable(
  'user_two_factor',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    secretIv: text('secret_iv').notNull(),
    secretTag: text('secret_tag').notNull(),
    secretCiphertext: text('secret_ciphertext').notNull(),
    enabledAt: tstz('enabled_at'),
    lastUsedStep: integer('last_used_step'),
    recoveryCodeHashes: jsonb('recovery_code_hashes').$type<string[]>().notNull().default([]),
    updatedAt: tstz('updated_at').notNull(),
  },
  (table) => [
    check(
      'user_two_factor_step_check',
      sql`${table.lastUsedStep} is null or ${table.lastUsedStep} >= 0`,
    ),
  ],
)

/**
 * Append-only evidence of the legal texts accepted at registration. user_id is deliberately not
 * a foreign key: the minimum proof record can outlive deletion of the operational account where
 * retention is required to establish or defend legal claims. The email itself is not duplicated.
 */
export const registrationLegalConsents = pgTable(
  'registration_legal_consents',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    emailHash: text('email_hash').notNull(),
    termsVersion: text('terms_version').notNull(),
    privacyVersion: text('privacy_version').notNull(),
    personalDataConsentVersion: text('personal_data_consent_version').notNull(),
    marketingAccepted: boolean('marketing_accepted').notNull(),
    marketingConsentVersion: text('marketing_consent_version'),
    effectiveDate: text('effective_date').notNull(),
    source: text('source').notNull(),
    client: text('client').notNull(),
    acceptedAt: tstz('accepted_at').notNull(),
  },
  (table) => [
    index('registration_legal_consents_user_time_idx').on(table.userId, table.acceptedAt),
    check(
      'registration_legal_consents_marketing_version_check',
      sql`(${table.marketingAccepted} = true and ${table.marketingConsentVersion} is not null) or (${table.marketingAccepted} = false and ${table.marketingConsentVersion} is null)`,
    ),
  ],
)

/**
 * Per-account, per-browser quick unlock. The device identifier is a SHA-256 digest of a
 * high-entropy HttpOnly cookie, not a fingerprint, IP address, or user-agent.
 * The four-digit PIN is never stored or accepted as a login credential.
 */
export const quickAccessDevices = pgTable(
  'quick_access_devices',
  {
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    deviceHash: text('device_hash').notNull(),
    pinHash: text('pin_hash').notNull(),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    createdAt: tstz('created_at').notNull(),
    updatedAt: tstz('updated_at').notNull(),
    revokedAt: tstz('revoked_at'),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.deviceHash] }),
    check('quick_access_failed_attempts_range', sql`${table.failedAttempts} >= 0 and ${table.failedAttempts} <= 5`),
  ],
)

/** Server-enforced idle lock, bound to the original identity session and trusted device. */
export const quickAccessSessionLocks = pgTable('quick_access_session_locks', {
  sessionId: text('session_id').primaryKey().references(() => authSessions.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  deviceHash: text('device_hash').notNull(),
  activeAt: tstz('active_at').notNull(),
  lockedAt: tstz('locked_at'),
  passwordVerifiedAt: tstz('password_verified_at'),
})

/** Registered WebAuthn public keys. No biometric material or private keys are stored. */
export const userPasskeys = pgTable(
  'user_passkeys',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    publicKey: text('public_key').notNull(),
    counter: bigint('counter', { mode: 'number' }).notNull().default(0),
    transports: jsonb('transports').$type<string[]>().notNull().default([]),
    name: text('name').notNull(),
    createdAt: tstz('created_at').notNull(),
    lastUsedAt: tstz('last_used_at'),
    revokedAt: tstz('revoked_at'),
  },
  (table) => [index('user_passkeys_user_idx').on(table.userId)],
)

/** One-use, 5-minute WebAuthn challenges persisted across API workers and restarts. */
export const passkeyChallenges = pgTable(
  'passkey_challenges',
  {
    id: text('id').primaryKey(),
    challenge: text('challenge').notNull(),
    kind: text('kind').notNull(),
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => authSessions.id, { onDelete: 'cascade' }),
    createdAt: tstz('created_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    consumedAt: tstz('consumed_at'),
  },
  (table) => [index('passkey_challenges_expiry_idx').on(table.expiresAt)],
)
