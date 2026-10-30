import type { WorkspaceSettingsPatch } from '@aera/ingestion'
import { eq, sql } from 'drizzle-orm'
import { TeamDrizzleTenantStore as BaseTeamDrizzleTenantStore } from './team-store'
import type { AeraDatabase } from './store'
import * as s from './schema'

const normalizePlans = (value: unknown): Readonly<Record<string, number>> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(
      ([channelKey, targetMinor]) =>
        channelKey.length > 0 &&
        Number.isSafeInteger(targetMinor) &&
        Number(targetMinor) > 0,
    )
    .map(([channelKey, targetMinor]) => [channelKey, Number(targetMinor)] as const)
    .sort(([a], [b]) => a.localeCompare(b))
  return Object.fromEntries(entries)
}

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
        .select({
          plans: sql<unknown>`cac_channel_plans`,
        })
        .from(s.workspaces)
        .where(eq(s.workspaces.id, workspaceId))
        .limit(1)
      if (!row) throw new Error('Workspace not found')
      return normalizePlans(row.plans)
    }

    return Object.assign(base, {
      async getWorkspace() {
        return { ...(await baseGetWorkspace()), cacChannelPlans: await readPlans() }
      },
      async updateWorkspace(patch: WorkspaceSettingsPatch) {
        const { cacChannelPlans, ...basePatch } = patch
        if (Object.keys(basePatch).length > 0) await baseUpdateWorkspace(basePatch)
        if (cacChannelPlans !== undefined) {
          const normalized = normalizePlans(cacChannelPlans)
          if (Object.keys(normalized).length !== Object.keys(cacChannelPlans).length)
            throw new Error('Invalid CAC channel plan')
          await db.execute(
            sql`update workspaces set cac_channel_plans = ${JSON.stringify(normalized)}::jsonb where id = ${workspaceId}`,
          )
        }
        return { ...(await baseGetWorkspace()), cacChannelPlans: await readPlans() }
      },
    })
  }
}
