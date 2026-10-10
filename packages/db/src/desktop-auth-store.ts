import type {
  DesktopAuthorizationCode,
  DesktopAuthorizationRepository,
} from '@aera/auth'
import { and, eq, gt, isNull } from 'drizzle-orm'
import { desktopAuthorizationCodes } from './desktop-auth-schema'
import type { AeraDatabase } from './store'

/**
 * Protocol-scoped repository. The table contains only hashes and PKCE binding data; the
 * plaintext authorization code exists only in the browser redirect and Desktop loopback flow.
 */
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
