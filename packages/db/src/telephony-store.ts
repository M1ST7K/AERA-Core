import { and, eq } from 'drizzle-orm'
import type { AeraDatabase } from './index'
import { telephonyExtensions } from './telephony-schema'

export type TelephonyExtension = { userId: string; extension: string; updatedAt: string }

export interface TelephonyExtensionStore {
  list(workspaceId: string): Promise<TelephonyExtension[]>
  /** `null` removes the user's extension. */
  set(workspaceId: string, userId: string, extension: string | null, at: string): Promise<void>
}

export class MemoryTelephonyExtensionStore implements TelephonyExtensionStore {
  private readonly rows = new Map<string, Map<string, TelephonyExtension>>()

  async list(workspaceId: string): Promise<TelephonyExtension[]> {
    return [...(this.rows.get(workspaceId)?.values() ?? [])].map((item) => ({ ...item }))
  }

  async set(workspaceId: string, userId: string, extension: string | null, at: string) {
    const rows = this.rows.get(workspaceId) ?? new Map<string, TelephonyExtension>()
    if (extension === null) rows.delete(userId)
    else rows.set(userId, { userId, extension, updatedAt: at })
    this.rows.set(workspaceId, rows)
  }
}

export class DrizzleTelephonyExtensionStore implements TelephonyExtensionStore {
  constructor(private readonly db: AeraDatabase) {}

  async list(workspaceId: string): Promise<TelephonyExtension[]> {
    const rows = await this.db
      .select()
      .from(telephonyExtensions)
      .where(eq(telephonyExtensions.workspaceId, workspaceId))
    return rows.map((row) => ({
      userId: row.userId,
      extension: row.extension,
      updatedAt: new Date(row.updatedAt).toISOString(),
    }))
  }

  async set(workspaceId: string, userId: string, extension: string | null, at: string) {
    if (extension === null) {
      await this.db
        .delete(telephonyExtensions)
        .where(
          and(
            eq(telephonyExtensions.workspaceId, workspaceId),
            eq(telephonyExtensions.userId, userId),
          ),
        )
      return
    }
    await this.db
      .insert(telephonyExtensions)
      .values({ workspaceId, userId, extension, updatedAt: at })
      .onConflictDoUpdate({
        target: [telephonyExtensions.workspaceId, telephonyExtensions.userId],
        set: { extension, updatedAt: at },
      })
  }
}
