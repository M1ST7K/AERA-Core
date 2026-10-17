import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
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
