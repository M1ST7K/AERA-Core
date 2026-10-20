import {
  isInsightLifecycleState,
  isInsightUsefulness,
  type ForecastHorizon,
  type ForecastSnapshotRecord,
  type ForecastSnapshotStore,
  type InsightStateRecord,
  type InsightStateStore,
} from '@aera/domain'
import { and, eq } from 'drizzle-orm'
import { forecastSnapshots, insightStates } from './onboarding-schema'
import type { AeraDatabase } from './store'

export class DrizzleInsightStateStore implements InsightStateStore {
  constructor(private readonly db: AeraDatabase) {}

  async get(workspaceId: string, fingerprint: string): Promise<InsightStateRecord | undefined> {
    const [row] = await this.db
      .select()
      .from(insightStates)
      .where(
        and(eq(insightStates.workspaceId, workspaceId), eq(insightStates.fingerprint, fingerprint)),
      )
      .limit(1)
    return row ? toRecord(row) : undefined
  }

  async list(workspaceId: string): Promise<InsightStateRecord[]> {
    const rows = await this.db
      .select()
      .from(insightStates)
      .where(eq(insightStates.workspaceId, workspaceId))
    return rows.map(toRecord)
  }

  async save(record: InsightStateRecord): Promise<InsightStateRecord> {
    await this.db
      .insert(insightStates)
      .values({
        workspaceId: record.workspaceId,
        fingerprint: record.fingerprint,
        lifecycle: record.lifecycle,
        usefulness: record.usefulness,
        updatedAt: record.updatedAt,
      })
      .onConflictDoUpdate({
        target: [insightStates.workspaceId, insightStates.fingerprint],
        set: {
          lifecycle: record.lifecycle,
          usefulness: record.usefulness,
          updatedAt: record.updatedAt,
        },
      })
    return record
  }
}

export class MemoryInsightStateStore implements InsightStateStore {
  private readonly rows = new Map<string, InsightStateRecord>()

  async get(workspaceId: string, fingerprint: string): Promise<InsightStateRecord | undefined> {
    return this.rows.get(`${workspaceId}:${fingerprint}`)
  }

  async list(workspaceId: string): Promise<InsightStateRecord[]> {
    return [...this.rows.values()].filter((row) => row.workspaceId === workspaceId)
  }

  async save(record: InsightStateRecord): Promise<InsightStateRecord> {
    this.rows.set(`${record.workspaceId}:${record.fingerprint}`, record)
    return record
  }
}

export class DrizzleForecastSnapshotStore implements ForecastSnapshotStore {
  constructor(private readonly db: AeraDatabase) {}

  async record(input: ForecastSnapshotRecord): Promise<void> {
    await this.db.insert(forecastSnapshots).values({
      id: input.id,
      workspaceId: input.workspaceId,
      horizon: input.horizon,
      asOf: input.asOf,
      projectedMinor: input.projectedMinor,
      actualMinor: input.actualMinor,
      createdAt: input.createdAt,
    })
  }

  async list(workspaceId: string): Promise<ForecastSnapshotRecord[]> {
    const rows = await this.db
      .select()
      .from(forecastSnapshots)
      .where(eq(forecastSnapshots.workspaceId, workspaceId))
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspaceId,
      horizon: row.horizon as ForecastHorizon,
      asOf: new Date(row.asOf).toISOString(),
      projectedMinor: row.projectedMinor,
      actualMinor: row.actualMinor,
      createdAt: new Date(row.createdAt).toISOString(),
    }))
  }
}

export class MemoryForecastSnapshotStore implements ForecastSnapshotStore {
  private readonly rows: ForecastSnapshotRecord[] = []

  async record(input: ForecastSnapshotRecord): Promise<void> {
    this.rows.push(input)
  }

  async list(workspaceId: string): Promise<ForecastSnapshotRecord[]> {
    return this.rows.filter((row) => row.workspaceId === workspaceId)
  }
}

function toRecord(row: typeof insightStates.$inferSelect): InsightStateRecord {
  return {
    workspaceId: row.workspaceId,
    fingerprint: row.fingerprint,
    lifecycle: isInsightLifecycleState(row.lifecycle) ? row.lifecycle : 'OPEN',
    usefulness: isInsightUsefulness(row.usefulness) ? row.usefulness : null,
    updatedAt: new Date(row.updatedAt).toISOString(),
  }
}
