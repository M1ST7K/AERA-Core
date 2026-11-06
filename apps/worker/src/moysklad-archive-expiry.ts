import type { DrizzleMoyskladReadStore } from '@aera/db'

/**
 * Best-effort periodic retention enforcement for encrypted MoySklad archives.
 * Must run even when archive intake is disabled: disabling a feature must NOT
 * disable deletion of previously collected sensitive data.
 *
 * Cross-process safety belongs in DrizzleMoyskladReadStore.purgeExpired(): each
 * worker may encounter the same expired grant; purging must be idempotent and
 * must not revoke a grant that was renewed concurrently.
 */
export class MoyskladArchiveExpiryPurger {
  private running = false

  constructor(
    private readonly store: Pick<DrizzleMoyskladReadStore, 'purgeExpired'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async tick(): Promise<number> {
    if (this.running) return 0
    this.running = true
    try {
      return await this.store.purgeExpired(this.now().toISOString())
    } finally {
      this.running = false
    }
  }
}
