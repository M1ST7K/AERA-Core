import {
  deriveFreeAccessStatus,
  projectFreeAccess,
  type FreeAccess,
  type FreeAccessLifecycle,
  type FreeAccessStatus,
} from '@aera/domain'
import { eq } from 'drizzle-orm'
import { freeAccess } from './onboarding-schema'
import type { AeraDatabase } from './store'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

export class DrizzleFreeAccessStore {
  constructor(private readonly db: AeraDatabase) {}

  async get(workspaceId: string): Promise<
    | {
        workspaceId: string
        activatedAt: string
        firstBriefGeneratedAt: string | null
        firstBriefViewedAt: string | null
        status: FreeAccessStatus
      }
    | undefined
  > {
    const [row] = await this.db
      .select()
      .from(freeAccess)
      .where(eq(freeAccess.workspaceId, workspaceId))
      .limit(1)
    if (!row) return undefined
    return {
      workspaceId: row.workspaceId,
      activatedAt: iso(row.activatedAt),
      firstBriefGeneratedAt: isoOrNull(row.firstBriefGeneratedAt),
      firstBriefViewedAt: isoOrNull(row.firstBriefViewedAt),
      status: row.status,
    }
  }

  async ensure(workspaceId: string, at: Date): Promise<void> {
    await this.db
      .insert(freeAccess)
      .values({
        workspaceId,
        activatedAt: at.toISOString(),
        status: 'ACTIVE',
        createdAt: at.toISOString(),
        updatedAt: at.toISOString(),
      })
      .onConflictDoNothing()
  }

  async recordBriefGenerated(workspaceId: string, at: Date): Promise<void> {
    await this.ensure(workspaceId, at)
    const existing = await this.get(workspaceId)
    if (existing?.firstBriefGeneratedAt) return
    const instant = at.toISOString()
    await this.db
      .update(freeAccess)
      .set({
        firstBriefGeneratedAt: instant,
        updatedAt: instant,
      })
      .where(eq(freeAccess.workspaceId, workspaceId))
  }

  async recordBriefViewed(workspaceId: string, at: Date): Promise<void> {
    await this.ensure(workspaceId, at)
    const existing = await this.get(workspaceId)
    if (existing?.firstBriefViewedAt) return
    const instant = at.toISOString()
    await this.db
      .update(freeAccess)
      .set({
        firstBriefViewedAt: instant,
        updatedAt: instant,
      })
      .where(eq(freeAccess.workspaceId, workspaceId))
  }

  async project(input: {
    workspaceId: string
    paid: boolean
    limit: number
    used: number
    at: Date
  }): Promise<FreeAccess> {
    await this.ensure(input.workspaceId, input.at)
    const row = await this.get(input.workspaceId)
    const projected = projectFreeAccess({
      workspaceId: input.workspaceId,
      activatedAt: row?.activatedAt ?? input.at.toISOString(),
      firstBriefGeneratedAt: row?.firstBriefGeneratedAt ?? null,
      firstBriefViewedAt: row?.firstBriefViewedAt ?? null,
      paid: input.paid,
      limit: input.limit,
      used: input.used,
    })
    const status = deriveFreeAccessStatus({ paid: input.paid, remaining: projected.aiRemaining })
    if (row?.status !== status) {
      await this.db
        .update(freeAccess)
        .set({ status, updatedAt: input.at.toISOString() })
        .where(eq(freeAccess.workspaceId, input.workspaceId))
    }
    return { ...projected, status }
  }
}

export class MemoryFreeAccessStore implements FreeAccessLifecycle {
  private readonly rows = new Map<
    string,
    {
      workspaceId: string
      activatedAt: string
      firstBriefGeneratedAt: string | null
      firstBriefViewedAt: string | null
      status: FreeAccessStatus
    }
  >()

  async ensure(workspaceId: string, at: Date): Promise<void> {
    if (this.rows.has(workspaceId)) return
    this.rows.set(workspaceId, {
      workspaceId,
      activatedAt: at.toISOString(),
      firstBriefGeneratedAt: null,
      firstBriefViewedAt: null,
      status: 'ACTIVE',
    })
  }

  async recordBriefGenerated(workspaceId: string, at: Date): Promise<void> {
    await this.ensure(workspaceId, at)
    const row = this.rows.get(workspaceId)
    if (!row || row.firstBriefGeneratedAt) return
    row.firstBriefGeneratedAt = at.toISOString()
  }

  async recordBriefViewed(workspaceId: string, at: Date): Promise<void> {
    await this.ensure(workspaceId, at)
    const row = this.rows.get(workspaceId)
    if (!row || row.firstBriefViewedAt) return
    row.firstBriefViewedAt = at.toISOString()
  }

  async project(input: {
    workspaceId: string
    paid: boolean
    limit: number
    used: number
    at: Date
  }): Promise<FreeAccess> {
    await this.ensure(input.workspaceId, input.at)
    const row = this.rows.get(input.workspaceId)!
    const projected = projectFreeAccess({
      workspaceId: input.workspaceId,
      activatedAt: row.activatedAt,
      firstBriefGeneratedAt: row.firstBriefGeneratedAt,
      firstBriefViewedAt: row.firstBriefViewedAt,
      paid: input.paid,
      limit: input.limit,
      used: input.used,
    })
    row.status = projected.status
    return projected
  }
}
