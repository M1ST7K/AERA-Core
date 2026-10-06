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
