import { sql } from 'drizzle-orm'
import { pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { users } from './schema'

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

export const phoneVerificationState = pgTable(
  'phone_verification_state',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    phoneNumber: text('phone_number').notNull(),
    verifiedAt: tstz('verified_at'),
    requestId: text('request_id'),
    challengeCreatedAt: tstz('challenge_created_at'),
    expiresAt: tstz('expires_at'),
    /** Immutable first-registration evidence; phone corrections never update these fields. */
    registrationTermsVersion: text('registration_terms_version'),
    registrationPrivacyPolicyVersion: text('registration_privacy_policy_version'),
    registrationLegalAcceptedAt: tstz('registration_legal_accepted_at'),
  },
  (table) => [
    uniqueIndex('phone_verification_state_phone_uq')
      .on(table.phoneNumber)
      .where(sql`${table.verifiedAt} is not null`),
    uniqueIndex('phone_verification_state_request_uq').on(table.requestId),
  ],
)
