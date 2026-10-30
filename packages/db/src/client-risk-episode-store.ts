import type { ClientRef } from '@aera/domain'
import { and, eq } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import { clientRiskEpisodes } from './client-risk-schema'

export type ClientRiskEpisodeTransition = {
  episode: number
  active: boolean
  /** True only when this transition starts a new risk episode. */
  entered: boolean
}

export interface ClientRiskEpisodeStore {
  transition(
    workspaceId: string,
    ref: ClientRef,
    risky: boolean,
    at: string,
  ): Promise<ClientRiskEpisodeTransition>
  /** Mark previously-active clients absent from the current complete snapshot as recovered. */
  finishSweep(workspaceId: string, seen: readonly ClientRef[], at: string): Promise<void>
}

const stateKey = (workspaceId: string, ref: ClientRef) => `${workspaceId}\u0000${ref.type}\u0000${ref.id}`

export class MemoryClientRiskEpisodeStore implements ClientRiskEpisodeStore {
  private readonly rows = new Map<
    string,
    { workspaceId: string; ref: ClientRef; episode: number; active: boolean; updatedAt: string }
  >()

  async transition(
    workspaceId: string,
    ref: ClientRef,
    risky: boolean,
    at: string,
  ): Promise<ClientRiskEpisodeTransition> {
    const key = stateKey(workspaceId, ref)
    const current = this.rows.get(key)
    if (!current && !risky) return { episode: 0, active: false, entered: false }
    const entered = risky && !current?.active
    const episode = entered ? (current?.episode ?? 0) + 1 : (current?.episode ?? 0)
    const active = risky
    this.rows.set(key, { workspaceId, ref: structuredClone(ref), episode, active, updatedAt: at })
    return { episode, active, entered }
  }

  async finishSweep(workspaceId: string, seen: readonly ClientRef[], at: string): Promise<void> {
    const present = new Set(seen.map((ref) => stateKey(workspaceId, ref)))
    for (const [key, row] of this.rows) {
      if (row.workspaceId !== workspaceId || !row.active || present.has(key)) continue
      this.rows.set(key, { ...row, active: false, updatedAt: at })
    }
  }
}

export class DrizzleClientRiskEpisodeStore implements ClientRiskEpisodeStore {
  constructor(private readonly db: AeraDatabase) {}

  async transition(
    workspaceId: string,
    ref: ClientRef,
    risky: boolean,
    at: string,
  ): Promise<ClientRiskEpisodeTransition> {
    const where = and(
      eq(clientRiskEpisodes.workspaceId, workspaceId),
      eq(clientRiskEpisodes.clientType, ref.type),
      eq(clientRiskEpisodes.clientId, ref.id),
    )

    if (!risky) {
      const [row] = await this.db
        .update(clientRiskEpisodes)
        .set({ active: false, updatedAt: at })
        .where(and(where, eq(clientRiskEpisodes.active, true)))
        .returning({ episode: clientRiskEpisodes.episode })
      return { episode: row?.episode ?? 0, active: false, entered: false }
    }

    return this.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(clientRiskEpisodes)
        .values({
          workspaceId,
          clientType: ref.type,
          clientId: ref.id,
          episode: 1,
          active: true,
          updatedAt: at,
        })
        .onConflictDoNothing()
        .returning({ episode: clientRiskEpisodes.episode })
      if (inserted[0]) return { episode: inserted[0].episode, active: true, entered: true }

      const [current] = await tx
        .select({ episode: clientRiskEpisodes.episode, active: clientRiskEpisodes.active })
        .from(clientRiskEpisodes)
        .where(where)
        .limit(1)
        .for('update')
      if (!current) throw new Error('Client risk episode state disappeared')
      if (current.active) return { episode: current.episode, active: true, entered: false }

      const episode = current.episode + 1
      await tx
        .update(clientRiskEpisodes)
        .set({ episode, active: true, updatedAt: at })
        .where(where)
      return { episode, active: true, entered: true }
    })
  }

  async finishSweep(workspaceId: string, seen: readonly ClientRef[], at: string): Promise<void> {
    const present = new Set(seen.map((ref) => `${ref.type}\u0000${ref.id}`))
    const active = await this.db
      .select({
        clientType: clientRiskEpisodes.clientType,
        clientId: clientRiskEpisodes.clientId,
      })
      .from(clientRiskEpisodes)
      .where(
        and(
          eq(clientRiskEpisodes.workspaceId, workspaceId),
          eq(clientRiskEpisodes.active, true),
        ),
      )
    for (const row of active) {
      if (present.has(`${row.clientType}\u0000${row.clientId}`)) continue
      await this.db
        .update(clientRiskEpisodes)
        .set({ active: false, updatedAt: at })
        .where(
          and(
            eq(clientRiskEpisodes.workspaceId, workspaceId),
            eq(clientRiskEpisodes.clientType, row.clientType),
            eq(clientRiskEpisodes.clientId, row.clientId),
            eq(clientRiskEpisodes.active, true),
          ),
        )
    }
  }
}
