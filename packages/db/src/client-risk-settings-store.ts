import type { ClientRiskRules } from '@aera/domain'
import { eq } from 'drizzle-orm'
import { clientRiskSettings } from './client-risk-schema'
import type { AeraDatabase } from './store'

export interface ClientRiskSettingsStore {
  get(workspaceId: string): Promise<Partial<ClientRiskRules> | undefined>
  /** null removes the row and restores domain defaults. */
  set(workspaceId: string, rules: Partial<ClientRiskRules> | null): Promise<void>
}

export class MemoryClientRiskSettingsStore implements ClientRiskSettingsStore {
  private readonly rules = new Map<string, Partial<ClientRiskRules>>()

  async get(workspaceId: string) {
    const rules = this.rules.get(workspaceId)
    return rules ? structuredClone(rules) : undefined
  }

  async set(workspaceId: string, rules: Partial<ClientRiskRules> | null) {
    if (rules === null) this.rules.delete(workspaceId)
    else this.rules.set(workspaceId, structuredClone(rules))
  }
}

export class DrizzleClientRiskSettingsStore implements ClientRiskSettingsStore {
  constructor(private readonly db: AeraDatabase) {}

  async get(workspaceId: string) {
    const [row] = await this.db
      .select({ rules: clientRiskSettings.rules })
      .from(clientRiskSettings)
      .where(eq(clientRiskSettings.workspaceId, workspaceId))
      .limit(1)
    return row ? structuredClone(row.rules) : undefined
  }

  async set(workspaceId: string, rules: Partial<ClientRiskRules> | null) {
    if (rules === null) {
      await this.db.delete(clientRiskSettings).where(eq(clientRiskSettings.workspaceId, workspaceId))
      return
    }
    await this.db
      .insert(clientRiskSettings)
      .values({ workspaceId, rules })
      .onConflictDoUpdate({
        target: clientRiskSettings.workspaceId,
        set: { rules },
      })
  }
}
