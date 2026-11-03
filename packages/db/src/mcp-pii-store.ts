import type { McpPiiPolicy } from '@aera/domain'
import { eq } from 'drizzle-orm'
import { workspaceMcpPiiSettings } from './access-schema'
import type { AeraDatabase } from './store'

export interface McpPiiSettingsStore {
  /** Undefined means the 152-FZ default: every field hidden. */
  get(workspaceId: string): Promise<McpPiiPolicy | undefined>
  set(workspaceId: string, fields: McpPiiPolicy, updatedBy: string, at: string): Promise<void>
}

export class MemoryMcpPiiSettingsStore implements McpPiiSettingsStore {
  private readonly rows = new Map<string, McpPiiPolicy>()

  async get(workspaceId: string) {
    const row = this.rows.get(workspaceId)
    return row ? structuredClone(row) : undefined
  }

  async set(workspaceId: string, fields: McpPiiPolicy, _updatedBy: string, _at: string) {
    this.rows.set(workspaceId, structuredClone(fields))
  }
}

export class DrizzleMcpPiiSettingsStore implements McpPiiSettingsStore {
  constructor(private readonly db: AeraDatabase) {}

  async get(workspaceId: string) {
    const [row] = await this.db
      .select()
      .from(workspaceMcpPiiSettings)
      .where(eq(workspaceMcpPiiSettings.workspaceId, workspaceId))
      .limit(1)
    return row ? structuredClone(row.fields) : undefined
  }

  async set(workspaceId: string, fields: McpPiiPolicy, updatedBy: string, at: string) {
    await this.db
      .insert(workspaceMcpPiiSettings)
      .values({ workspaceId, fields, updatedBy, updatedAt: at })
      .onConflictDoUpdate({
        target: workspaceMcpPiiSettings.workspaceId,
        set: { fields, updatedBy, updatedAt: at },
      })
  }
}
