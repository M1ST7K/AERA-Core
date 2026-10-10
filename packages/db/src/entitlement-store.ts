import { randomUUID } from 'node:crypto'
import {
  entitlementChangeEvent,
  ManualEntitlementReductionError,
  type EntitlementRepository,
} from '@aera/entitlements'
import type { EntitlementGrant } from '@aera/domain'
import { and, asc, eq, sql } from 'drizzle-orm'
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
  constructor(
    private readonly db: AeraDatabase,
    private readonly now: () => Date = () => new Date(),
  ) {}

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
    await this.db.transaction(async (tx) => {
      if (grant.sourceType === 'MANUAL') {
        const lockKey = `aera:manual-entitlement:${grant.workspaceId}:${grant.key}`
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`)
      }

      const [existing] = await tx
        .select({
          workspaceId: s.entitlementGrants.workspaceId,
          sourceType: s.entitlementGrants.sourceType,
          sourceId: s.entitlementGrants.sourceId,
          key: s.entitlementGrants.key,
          booleanValue: s.entitlementGrants.booleanValue,
          numberValue: s.entitlementGrants.numberValue,
          startsAt: s.entitlementGrants.startsAt,
          endsAt: s.entitlementGrants.endsAt,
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

      if (grant.sourceType === 'MANUAL') {
        const manual = await tx
          .select({
            sourceId: s.entitlementGrants.sourceId,
            startsAt: s.entitlementGrants.startsAt,
            endsAt: s.entitlementGrants.endsAt,
            booleanValue: s.entitlementGrants.booleanValue,
            numberValue: s.entitlementGrants.numberValue,
          })
          .from(s.entitlementGrants)
          .where(
            and(
              eq(s.entitlementGrants.workspaceId, grant.workspaceId),
              eq(s.entitlementGrants.key, grant.key),
              eq(s.entitlementGrants.sourceType, 'MANUAL'),
            ),
          )

        const grantStart = Date.parse(grant.startsAt)
        for (const current of manual) {
          if (current.sourceId !== grant.sourceId && Date.parse(current.startsAt) >= grantStart)
            throw new ManualEntitlementReductionError()

          const activeAtGrantStart =
            Date.parse(current.startsAt) <= grantStart &&
            (current.endsAt === null || Date.parse(current.endsAt) > grantStart)
          if (
            activeAtGrantStart &&
            ((typeof grant.value === 'boolean' &&
              grant.value === false &&
              current.booleanValue === true) ||
              (typeof grant.value === 'number' &&
                current.numberValue !== null &&
                current.numberValue > grant.value))
          )
            throw new ManualEntitlementReductionError()
        }
      }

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
      const existingValue = existing?.booleanValue ?? existing?.numberValue ?? null
      const changed =
        !existing ||
        existingValue !== grant.value ||
        iso(existing.startsAt) !== iso(grant.startsAt) ||
        isoOrNull(existing.endsAt) !== isoOrNull(grant.endsAt)

      await tx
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

      if (changed) {
        const event = entitlementChangeEvent(grant, 'UPSERT', this.now().toISOString())
        await tx.insert(s.auditLog).values({
          id: `aud_ent_${randomUUID()}`,
          workspaceId: grant.workspaceId,
          actorId: 'system:entitlements',
          action: event.type,
          targetType: 'entitlement_grant',
          targetId: grant.id,
          ipHash: null,
          requestId: null,
          at: event.at,
          details: event,
        })
      }
    })
  }

  async expireGrant(id: string, workspaceId: string, endsAt: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(s.entitlementGrants)
        .where(eq(s.entitlementGrants.id, id))
        .limit(1)
      if (!existing) return
      if (existing.workspaceId !== workspaceId)
        throw new Error('Entitlement grant expiry outside workspace rejected')
      if (isoOrNull(existing.endsAt) === iso(endsAt)) return

      await tx.update(s.entitlementGrants).set({ endsAt }).where(eq(s.entitlementGrants.id, id))
      const grant = toGrant(existing)
      const event = entitlementChangeEvent(grant, 'EXPIRE', this.now().toISOString())
      await tx.insert(s.auditLog).values({
        id: `aud_ent_${randomUUID()}`,
        workspaceId,
        actorId: 'system:entitlements',
        action: event.type,
        targetType: 'entitlement_grant',
        targetId: id,
        ipHash: null,
        requestId: null,
        at: event.at,
        details: event,
      })
    })
  }
}
