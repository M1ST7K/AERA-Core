import { sql } from 'drizzle-orm'
import { index, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { users } from './schema'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

/**
 * Short-lived Desktop authorization codes. Plaintext codes are never stored; rows contain only
 * the SHA-256 code hash plus the PKCE/redirect binding needed for one atomic exchange.
 */
export const desktopAuthorizationCodes = pgTable(
  'desktop_authorization_codes',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull().unique(),
    codeChallenge: text('code_challenge').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    createdAt: tstz('created_at').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    usedAt: tstz('used_at'),
  },
  (t) => [
    index('desktop_authorization_codes_user_idx').on(t.userId),
    index('desktop_authorization_codes_expiry_idx').on(t.expiresAt),
    index('desktop_authorization_codes_open_idx')
      .on(t.expiresAt)
      .where(sql`${t.usedAt} is null`),
  ],
)
