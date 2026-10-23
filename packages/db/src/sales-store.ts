import {
  SalesGoalExistsError,
  salesGoalKey,
  type ForecastSubmission,
  type ForecastSubmissionStore,
  type SalesGoal,
  type SalesGoalStore,
} from '@aera/domain'
import { and, asc, eq } from 'drizzle-orm'
import { forecastSubmissions, salesGoals } from './sales-schema'
import type { AeraDatabase } from './store'

export class DrizzleSalesGoalStore implements SalesGoalStore {
  constructor(private readonly db: AeraDatabase) {}

  async list(workspaceId: string): Promise<SalesGoal[]> {
    const rows = await this.db
      .select()
      .from(salesGoals)
      .where(eq(salesGoals.workspaceId, workspaceId))
      .orderBy(asc(salesGoals.periodStart), asc(salesGoals.createdAt), asc(salesGoals.id))
    return rows.map(toGoal)
  }

  async get(workspaceId: string, id: string): Promise<SalesGoal | undefined> {
    const [row] = await this.db
      .select()
      .from(salesGoals)
      .where(and(eq(salesGoals.workspaceId, workspaceId), eq(salesGoals.id, id)))
      .limit(1)
    return row ? toGoal(row) : undefined
  }

  async create(goal: SalesGoal): Promise<SalesGoal> {
    const inserted = await this.db
      .insert(salesGoals)
      .values(goal)
      .onConflictDoNothing()
      .returning({ id: salesGoals.id })
    if (inserted.length === 0) {
      const existing = (await this.list(goal.workspaceId)).find(
        (row) => row.archivedAt === null && salesGoalKey(row) === salesGoalKey(goal),
      )
      throw new SalesGoalExistsError(existing?.id ?? goal.id)
    }
    return goal
  }

  async save(goal: SalesGoal): Promise<SalesGoal> {
    await this.db
      .update(salesGoals)
      .set({ target: goal.target, updatedAt: goal.updatedAt, archivedAt: goal.archivedAt })
      .where(and(eq(salesGoals.workspaceId, goal.workspaceId), eq(salesGoals.id, goal.id)))
    return goal
  }
}

export class MemorySalesGoalStore implements SalesGoalStore {
  private readonly rows = new Map<string, SalesGoal>()

  async list(workspaceId: string): Promise<SalesGoal[]> {
    return [...this.rows.values()]
      .filter((row) => row.workspaceId === workspaceId)
      .sort(
        (a, b) =>
          a.periodStart.localeCompare(b.periodStart) ||
          a.createdAt.localeCompare(b.createdAt) ||
          a.id.localeCompare(b.id),
      )
      .map((row) => ({ ...row }))
  }

  async get(workspaceId: string, id: string): Promise<SalesGoal | undefined> {
    const row = this.rows.get(id)
    return row && row.workspaceId === workspaceId ? { ...row } : undefined
  }

  async create(goal: SalesGoal): Promise<SalesGoal> {
    const existing = [...this.rows.values()].find(
      (row) =>
        row.workspaceId === goal.workspaceId &&
        row.archivedAt === null &&
        salesGoalKey(row) === salesGoalKey(goal),
    )
    if (existing || this.rows.has(goal.id)) throw new SalesGoalExistsError(existing?.id ?? goal.id)
    this.rows.set(goal.id, { ...goal })
    return goal
  }

  async save(goal: SalesGoal): Promise<SalesGoal> {
    const row = this.rows.get(goal.id)
    if (row && row.workspaceId === goal.workspaceId) this.rows.set(goal.id, { ...goal })
    return goal
  }
}

export class DrizzleForecastSubmissionStore implements ForecastSubmissionStore {
  constructor(private readonly db: AeraDatabase) {}

  async append(submission: ForecastSubmission): Promise<ForecastSubmission> {
    await this.db.insert(forecastSubmissions).values(submission)
    return submission
  }

  async list(workspaceId: string, periodStart: string): Promise<ForecastSubmission[]> {
    const rows = await this.db
      .select()
      .from(forecastSubmissions)
      .where(
        and(
          eq(forecastSubmissions.workspaceId, workspaceId),
          eq(forecastSubmissions.periodStart, periodStart),
        ),
      )
      .orderBy(asc(forecastSubmissions.submittedAt), asc(forecastSubmissions.id))
    return rows.map((row) => ({
      ...row,
      submittedAt: new Date(row.submittedAt).toISOString(),
    }))
  }
}

export class MemoryForecastSubmissionStore implements ForecastSubmissionStore {
  private readonly rows: ForecastSubmission[] = []

  async append(submission: ForecastSubmission): Promise<ForecastSubmission> {
    this.rows.push({ ...submission })
    return submission
  }

  async list(workspaceId: string, periodStart: string): Promise<ForecastSubmission[]> {
    return this.rows
      .filter((row) => row.workspaceId === workspaceId && row.periodStart === periodStart)
      .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.id.localeCompare(b.id))
      .map((row) => ({ ...row }))
  }
}

function toGoal(row: typeof salesGoals.$inferSelect): SalesGoal {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    metric: row.metric as SalesGoal['metric'],
    scope: row.scope as SalesGoal['scope'],
    ownerUserId: row.ownerUserId,
    periodKind: row.periodKind as SalesGoal['periodKind'],
    periodStart: row.periodStart,
    target: row.target,
    currency: row.currency,
    createdBy: row.createdBy,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    archivedAt: row.archivedAt === null ? null : new Date(row.archivedAt).toISOString(),
  }
}
