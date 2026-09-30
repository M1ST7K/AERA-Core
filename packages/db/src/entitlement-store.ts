import type { EntitlementRepository } from '@aera/entitlements'
import type { EntitlementGrant } from '@aera/domain'
import { asc, eq } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import * as s from './schema'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function toGrant(row: typeof s.entitlementGrants.$inferSelect): EntitlementGrant {
  const value = row.booleanValue ?? row.numberValue
  if (value === null) throw new Error('Entitlement grant row has no value')
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    key: row.key as EntitlementGrant['key'],
    value,
    sourceType: row.sourceType,
    sourceId: row.sourceId,
    startsAt: iso(row.startsAt),
    endsAt: isoOrNull(row.endsAt),
    createdAt: iso(row.createdAt),
  }
}

export class DrizzleEntitlementRepository implements EntitlementRepository {
  constructor(private readonly db: AeraDatabase) {}

  async listGrants(workspaceId: string): Promise<EntitlementGrant[]> {
    return (
      await this.db
        .select()
        .from(s.entitlementGrants)
        .where(eq(s.entitlementGrants.workspaceId, workspaceId))
        .orderBy(asc(s.entitlementGrants.startsAt), asc(s.entitlementGrants.id))
    ).map(toGrant)
  }

  async saveGrant(grant: EntitlementGrant): Promise<void> {
    const [existing] = await this.db
      .select({
        workspaceId: s.entitlementGrants.workspaceId,
        sourceType: s.entitlementGrants.sourceType,
        sourceId: s.entitlementGrants.sourceId,
        key: s.entitlementGrants.key,
      })
      .from(s.entitlementGrants)
      .where(eq(s.entitlementGrants.id, grant.id))
      .limit(1)

    if (
      existing &&
      (existing.workspaceId !== grant.workspaceId ||
        existing.sourceType !== grant.sourceType ||
        existing.sourceId !== grant.sourceId ||
        existing.key !== grant.key)
    )
      throw new Error('Entitlement grant identity mutation rejected')

    const values = {
      id: grant.id,
      workspaceId: grant.workspaceId,
      key: grant.key,
      booleanValue: typeof grant.value === 'boolean' ? grant.value : null,
      numberValue: typeof grant.value === 'number' ? grant.value : null,
      sourceType: grant.sourceType,
      sourceId: grant.sourceId,
      startsAt: grant.startsAt,
      endsAt: grant.endsAt,
      createdAt: grant.createdAt,
    }

    await this.db
      .insert(s.entitlementGrants)
      .values(values)
      .onConflictDoUpdate({
        target: [
          s.entitlementGrants.workspaceId,
          s.entitlementGrants.key,
          s.entitlementGrants.sourceType,
          s.entitlementGrants.sourceId,
        ],
        set: {
          booleanValue: values.booleanValue,
          numberValue: values.numberValue,
          startsAt: values.startsAt,
          endsAt: values.endsAt,
        },
      })
  }
  async expireGrant(id: string, workspaceId: string, endsAt: string): Promise<void> {
    const [existing] = await this.db
      .select({ workspaceId: s.entitlementGrants.workspaceId })
      .from(s.entitlementGrants)
      .where(eq(s.entitlementGrants.id, id))
      .limit(1)
    if (!existing) return
    if (existing.workspaceId !== workspaceId)
      throw new Error('Entitlement grant expiry outside workspace rejected')

    await this.db
      .update(s.entitlementGrants)
      .set({ endsAt })
      .where(eq(s.entitlementGrants.id, id))
  }

}
