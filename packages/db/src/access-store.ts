import type { AccessAssignment, AccessTeam, RecordPermissionSet } from '@aera/domain'
import { and, eq } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import * as a from './access-schema'

/** Record access of one workspace. Every method is bound to the workspace it was opened for. */
export type AccessPolicyRepository = {
  listTeams(): Promise<AccessTeam[]>
  /** Inserts or replaces the team and its member list. `name_taken` when another team has the name. */
  saveTeam(team: AccessTeam): Promise<'ok' | 'name_taken'>
  deleteTeam(teamId: string): Promise<'ok' | 'missing'>
  listRecordPermissionSets(): Promise<RecordPermissionSet[]>
  saveRecordPermissionSet(set: RecordPermissionSet): Promise<'ok' | 'name_taken'>
  /** A set still assigned to someone is not deleted. */
  deleteRecordPermissionSet(setId: string): Promise<'ok' | 'missing' | 'in_use'>
  listAssignments(): Promise<AccessAssignment[]>
  /** null removes the assignment, so the member falls back to the role default. */
  setAssignment(
    userId: string,
    assignment: Omit<AccessAssignment, 'workspaceId' | 'userId'> | null,
  ): Promise<'ok' | 'missing_set'>
  /** Drops a member from every team and assignment, e.g. when they leave the workspace. */
  forgetUser(userId: string): Promise<void>
}

export type AccessPolicyStore = {
  forWorkspace(workspaceId: string): AccessPolicyRepository
}

const clone = <T>(value: T): T => structuredClone(value)
const sameName = (a: string, b: string) =>
  a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase()

/** Demo/test store with the same contract as PostgreSQL. */
export class MemoryAccessPolicyStore implements AccessPolicyStore {
  private readonly teams = new Map<string, AccessTeam>()
  private readonly sets = new Map<string, RecordPermissionSet>()
  private readonly assignments = new Map<string, AccessAssignment>()

  forWorkspace(workspaceId: string): AccessPolicyRepository {
    const teamsHere = () => [...this.teams.values()].filter((t) => t.workspaceId === workspaceId)
    const setsHere = () => [...this.sets.values()].filter((s) => s.workspaceId === workspaceId)
    const key = (userId: string) => `${workspaceId}\u0000${userId}`
    return {
      listTeams: async () => teamsHere().sort(byName).map(clone),
      saveTeam: async (team) => {
        const existing = this.teams.get(team.id)
        if (existing && existing.workspaceId !== workspaceId)
          throw new Error('team belongs to another workspace')
        if (teamsHere().some((t) => t.id !== team.id && sameName(t.name, team.name)))
          return 'name_taken'
        const memberUserIds = [...new Set(team.memberUserIds)].sort()
        this.teams.set(team.id, clone({ ...team, workspaceId, memberUserIds }))
        return 'ok'
      },
      deleteTeam: async (teamId) => {
        const team = this.teams.get(teamId)
        if (!team || team.workspaceId !== workspaceId) return 'missing'
        this.teams.delete(teamId)
        return 'ok'
      },
      listRecordPermissionSets: async () => setsHere().sort(byName).map(clone),
      saveRecordPermissionSet: async (set) => {
        const existing = this.sets.get(set.id)
        if (existing && existing.workspaceId !== workspaceId)
          throw new Error('permission set belongs to another workspace')
        if (setsHere().some((s) => s.id !== set.id && sameName(s.name, set.name)))
          return 'name_taken'
        this.sets.set(set.id, clone({ ...set, workspaceId }))
        return 'ok'
      },
      deleteRecordPermissionSet: async (setId) => {
        const set = this.sets.get(setId)
        if (!set || set.workspaceId !== workspaceId) return 'missing'
        for (const assignment of this.assignments.values())
          if (assignment.workspaceId === workspaceId && assignment.permissionSetId === setId)
            return 'in_use'
        this.sets.delete(setId)
        return 'ok'
      },
      listAssignments: async () =>
        [...this.assignments.values()]
          .filter((x) => x.workspaceId === workspaceId)
          .sort((x, y) => x.userId.localeCompare(y.userId))
          .map(clone),
      setAssignment: async (userId, assignment) => {
        if (!assignment) {
          this.assignments.delete(key(userId))
          return 'ok'
        }
        const set = this.sets.get(assignment.permissionSetId)
        if (!set || set.workspaceId !== workspaceId) return 'missing_set'
        this.assignments.set(key(userId), { ...assignment, workspaceId, userId })
        return 'ok'
      },
      forgetUser: async (userId) => {
        this.assignments.delete(key(userId))
        for (const team of teamsHere())
          if (team.memberUserIds.includes(userId))
            this.teams.set(team.id, {
              ...team,
              memberUserIds: team.memberUserIds.filter((id) => id !== userId),
            })
      },
    }
  }
}

const byName = (x: { name: string }, y: { name: string }) => x.name.localeCompare(y.name)
const iso = (value: string): string => new Date(value).toISOString()

function isUniqueViolation(error: unknown): boolean {
  const code = error as { code?: unknown; cause?: { code?: unknown } } | null
  return code?.code === '23505' || code?.cause?.code === '23505'
}

export class DrizzleAccessPolicyStore implements AccessPolicyStore {
  constructor(private readonly db: AeraDatabase) {}

  forWorkspace(workspaceId: string): AccessPolicyRepository {
    const db = this.db
    const nameTaken = async (
      table: typeof a.accessTeams | typeof a.accessPermissionSets,
      id: string,
      name: string,
    ) => {
      const rows = await db
        .select({ id: table.id, name: table.name })
        .from(table)
        .where(eq(table.workspaceId, workspaceId))
      return rows.some((row) => row.id !== id && sameName(row.name, name))
    }
    return {
      listTeams: async () => {
        const teams = await db
          .select()
          .from(a.accessTeams)
          .where(eq(a.accessTeams.workspaceId, workspaceId))
        const members = await db
          .select()
          .from(a.accessTeamMembers)
          .where(eq(a.accessTeamMembers.workspaceId, workspaceId))
        return teams
          .map((row): AccessTeam => ({
            id: row.id,
            workspaceId: row.workspaceId,
            name: row.name,
            memberUserIds: members
              .filter((m) => m.teamId === row.id)
              .map((m) => m.userId)
              .sort(),
            createdAt: iso(row.createdAt),
            updatedAt: iso(row.updatedAt),
          }))
          .sort(byName)
      },
      saveTeam: async (team) => {
        if (await nameTaken(a.accessTeams, team.id, team.name)) return 'name_taken'
        try {
          await db.transaction(async (tx) => {
            const [existing] = await tx
              .select({ workspaceId: a.accessTeams.workspaceId })
              .from(a.accessTeams)
              .where(eq(a.accessTeams.id, team.id))
            if (existing && existing.workspaceId !== workspaceId)
              throw new Error('team belongs to another workspace')
            await tx
              .insert(a.accessTeams)
              .values({
                id: team.id,
                workspaceId,
                name: team.name,
                createdAt: team.createdAt,
                updatedAt: team.updatedAt,
              })
              .onConflictDoUpdate({
                target: a.accessTeams.id,
                set: { name: team.name, updatedAt: team.updatedAt },
              })
            await tx.delete(a.accessTeamMembers).where(eq(a.accessTeamMembers.teamId, team.id))
            if (team.memberUserIds.length > 0)
              await tx.insert(a.accessTeamMembers).values(
                [...new Set(team.memberUserIds)].map((userId) => ({
                  workspaceId,
                  teamId: team.id,
                  userId,
                })),
              )
          })
        } catch (error) {
          if (isUniqueViolation(error)) return 'name_taken'
          throw error
        }
        return 'ok'
      },
      deleteTeam: async (teamId) => {
        const deleted = await db
          .delete(a.accessTeams)
          .where(and(eq(a.accessTeams.workspaceId, workspaceId), eq(a.accessTeams.id, teamId)))
          .returning({ id: a.accessTeams.id })
        return deleted.length > 0 ? 'ok' : 'missing'
      },
      listRecordPermissionSets: async () => {
        const rows = await db
          .select()
          .from(a.accessPermissionSets)
          .where(eq(a.accessPermissionSets.workspaceId, workspaceId))
        return rows
          .map((row): RecordPermissionSet => ({
            id: row.id,
            workspaceId: row.workspaceId,
            name: row.name,
            description: row.description,
            grants: row.grants,
            createdAt: iso(row.createdAt),
            updatedAt: iso(row.updatedAt),
          }))
          .sort(byName)
      },
      saveRecordPermissionSet: async (set) => {
        if (await nameTaken(a.accessPermissionSets, set.id, set.name)) return 'name_taken'
        const [existing] = await db
          .select({ workspaceId: a.accessPermissionSets.workspaceId })
          .from(a.accessPermissionSets)
          .where(eq(a.accessPermissionSets.id, set.id))
        if (existing && existing.workspaceId !== workspaceId)
          throw new Error('permission set belongs to another workspace')
        try {
          await db
            .insert(a.accessPermissionSets)
            .values({
              id: set.id,
              workspaceId,
              name: set.name,
              description: set.description,
              grants: set.grants,
              createdAt: set.createdAt,
              updatedAt: set.updatedAt,
            })
            .onConflictDoUpdate({
              target: a.accessPermissionSets.id,
              set: {
                name: set.name,
                description: set.description,
                grants: set.grants,
                updatedAt: set.updatedAt,
              },
            })
        } catch (error) {
          if (isUniqueViolation(error)) return 'name_taken'
          throw error
        }
        return 'ok'
      },
      deleteRecordPermissionSet: async (setId) => {
        const [set] = await db
          .select({ id: a.accessPermissionSets.id })
          .from(a.accessPermissionSets)
          .where(
            and(
              eq(a.accessPermissionSets.workspaceId, workspaceId),
              eq(a.accessPermissionSets.id, setId),
            ),
          )
        if (!set) return 'missing'
        const [used] = await db
          .select({ userId: a.accessAssignments.userId })
          .from(a.accessAssignments)
          .where(
            and(
              eq(a.accessAssignments.workspaceId, workspaceId),
              eq(a.accessAssignments.permissionSetId, setId),
            ),
          )
          .limit(1)
        if (used) return 'in_use'
        try {
          await db.delete(a.accessPermissionSets).where(eq(a.accessPermissionSets.id, setId))
        } catch (error) {
          // An assignment written between the check and the delete is held by the FK.
          if ((error as { code?: unknown; cause?: { code?: unknown } }).code === '23503')
            return 'in_use'
          if ((error as { cause?: { code?: unknown } }).cause?.code === '23503') return 'in_use'
          throw error
        }
        return 'ok'
      },
      listAssignments: async () => {
        const rows = await db
          .select()
          .from(a.accessAssignments)
          .where(eq(a.accessAssignments.workspaceId, workspaceId))
        return rows
          .map((row): AccessAssignment => ({
            workspaceId: row.workspaceId,
            userId: row.userId,
            permissionSetId: row.permissionSetId,
            assignedBy: row.assignedBy,
            assignedAt: iso(row.assignedAt),
          }))
          .sort((x, y) => x.userId.localeCompare(y.userId))
      },
      setAssignment: async (userId, assignment) => {
        if (!assignment) {
          await db
            .delete(a.accessAssignments)
            .where(
              and(
                eq(a.accessAssignments.workspaceId, workspaceId),
                eq(a.accessAssignments.userId, userId),
              ),
            )
          return 'ok'
        }
        const [set] = await db
          .select({ id: a.accessPermissionSets.id })
          .from(a.accessPermissionSets)
          .where(
            and(
              eq(a.accessPermissionSets.workspaceId, workspaceId),
              eq(a.accessPermissionSets.id, assignment.permissionSetId),
            ),
          )
        if (!set) return 'missing_set'
        await db
          .insert(a.accessAssignments)
          .values({ workspaceId, userId, ...assignment })
          .onConflictDoUpdate({
            target: [a.accessAssignments.workspaceId, a.accessAssignments.userId],
            set: {
              permissionSetId: assignment.permissionSetId,
              assignedBy: assignment.assignedBy,
              assignedAt: assignment.assignedAt,
            },
          })
        return 'ok'
      },
      forgetUser: async (userId) => {
        await db.transaction(async (tx) => {
          await tx
            .delete(a.accessAssignments)
            .where(
              and(
                eq(a.accessAssignments.workspaceId, workspaceId),
                eq(a.accessAssignments.userId, userId),
              ),
            )
          await tx
            .delete(a.accessTeamMembers)
            .where(
              and(
                eq(a.accessTeamMembers.workspaceId, workspaceId),
                eq(a.accessTeamMembers.userId, userId),
              ),
            )
        })
      },
    }
  }
}
