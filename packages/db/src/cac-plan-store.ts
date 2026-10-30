import { isValidCacChannelPlans } from '@aera/domain'
import type { WorkspaceSettingsPatch } from '@aera/ingestion'
import { eq, sql } from 'drizzle-orm'
import { TeamDrizzleTenantStore as BaseTeamDrizzleTenantStore } from './team-store'
import type { AeraDatabase } from './store'
import * as s from './schema'

const sortedPlans = (plans: Readonly<Record<string, number>>): Readonly<Record<string, number>> =>
  Object.fromEntries(Object.entries(plans).sort(([a], [b]) => a.localeCompare(b)))

/**
 * Adds the CAC planning setting introduced by migration 0063 without duplicating the canonical
 * workspace table schema. The rest of tenant/team persistence remains exactly the base store.
 */
export class CacPlanTeamDrizzleTenantStore extends BaseTeamDrizzleTenantStore {
  constructor(private readonly cacDb: AeraDatabase) {
    super(cacDb)
  }

  override async forWorkspace(workspaceId: string) {
    const base = await super.forWorkspace(workspaceId)
    const db = this.cacDb
    const baseGetWorkspace = base.getWorkspace.bind(base)
    const baseUpdateWorkspace = base.updateWorkspace.bind(base)

    const readPlans = async (): Promise<Readonly<Record<string, number>>> => {
      const [row] = await db
        .select({ plans: sql<unknown>`cac_channel_plans` })
        .from(s.workspaces)
        .where(eq(s.workspaces.id, workspaceId))
        .limit(1)
      if (!row) throw new Error('Workspace not found')
      return isValidCacChannelPlans(row.plans) ? sortedPlans(row.plans) : {}
    }

    return Object.assign(base, {
      async getWorkspace() {
        return { ...(await baseGetWorkspace()), cacChannelPlans: await readPlans() }
      },
      async updateWorkspace(patch: WorkspaceSettingsPatch) {
        const { cacChannelPlans, ...basePatch } = patch
        if (Object.keys(basePatch).length > 0) await baseUpdateWorkspace(basePatch)
        if (cacChannelPlans !== undefined) {
          if (!isValidCacChannelPlans(cacChannelPlans)) throw new Error('Invalid CAC channel plan')
          const normalized = sortedPlans(cacChannelPlans)
          await db.execute(
            sql`update workspaces set cac_channel_plans = ${JSON.stringify(normalized)}::jsonb where id = ${workspaceId}`,
          )
        }
        return { ...(await baseGetWorkspace()), cacChannelPlans: await readPlans() }
      },
    })
  }
}
