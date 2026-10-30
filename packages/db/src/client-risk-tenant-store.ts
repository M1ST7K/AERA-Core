import { DrizzleClientRiskEpisodeStore } from './client-risk-episode-store'
import { DrizzleClientRiskSettingsStore } from './client-risk-settings-store'
import { TeamDrizzleTenantStore } from './team-store'
import type { AeraDatabase } from './store'

/**
 * Adds churn-risk workspace settings/episode state without coupling the canonical workspaces table
 * to one product feature. All tenant/team behavior remains delegated to TeamDrizzleTenantStore.
 */
export class ClientRiskTeamDrizzleTenantStore extends TeamDrizzleTenantStore {
  private readonly clientRiskSettings: DrizzleClientRiskSettingsStore
  private readonly clientRiskEpisodes: DrizzleClientRiskEpisodeStore

  constructor(db: AeraDatabase) {
    super(db)
    this.clientRiskSettings = new DrizzleClientRiskSettingsStore(db)
    this.clientRiskEpisodes = new DrizzleClientRiskEpisodeStore(db)
  }

  override async forWorkspace(workspaceId: string) {
    const repo = await super.forWorkspace(workspaceId)
    const baseGetWorkspace = repo.getWorkspace.bind(repo)
    const baseUpdateWorkspace = repo.updateWorkspace.bind(repo)
    const settings = this.clientRiskSettings
    const episodes = this.clientRiskEpisodes

    const getWorkspace = async () => {
      const workspace = await baseGetWorkspace()
      const rules = await settings.get(workspaceId)
      return rules === undefined ? workspace : { ...workspace, clientRiskRules: rules }
    }

    return Object.assign(repo, {
      getWorkspace,
      clientRiskEpisodes: episodes,
      async updateWorkspace(patch: Parameters<typeof baseUpdateWorkspace>[0]) {
        const { clientRiskRules, ...workspacePatch } = patch
        if (Object.keys(workspacePatch).length > 0) await baseUpdateWorkspace(workspacePatch)
        if (clientRiskRules !== undefined) await settings.set(workspaceId, clientRiskRules)
        return getWorkspace()
      },
    })
  }
}
