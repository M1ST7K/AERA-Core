import type {
  DesktopAuthorizationCode,
  DesktopAuthorizationRepository,
} from '@aera/auth'
import { and, eq, gt, isNull } from 'drizzle-orm'
import { index, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { users } from './schema'
import type { AeraDatabase } from './store'

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

/**
 * Protocol-scoped table. It intentionally contains only hashes and PKCE binding data; the
 * plaintext authorization code exists only in the browser redirect and Desktop loopback flow.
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
  ],
)

export class DrizzleDesktopAuthorizationRepository implements DesktopAuthorizationRepository {
  constructor(private readonly db: AeraDatabase) {}

  async create(record: DesktopAuthorizationCode): Promise<void> {
    await this.db.insert(desktopAuthorizationCodes).values(record)
  }

  async consume(input: {
    codeHash: string
    codeChallenge: string
    redirectUri: string
    at: string
  }): Promise<{ userId: string } | null> {
    const [row] = await this.db
      .update(desktopAuthorizationCodes)
      .set({ usedAt: input.at })
      .where(
        and(
          eq(desktopAuthorizationCodes.codeHash, input.codeHash),
          eq(desktopAuthorizationCodes.codeChallenge, input.codeChallenge),
          eq(desktopAuthorizationCodes.redirectUri, input.redirectUri),
          isNull(desktopAuthorizationCodes.usedAt),
          gt(desktopAuthorizationCodes.expiresAt, input.at),
        ),
      )
      .returning({ userId: desktopAuthorizationCodes.userId })
    return row ?? null
  }
}
