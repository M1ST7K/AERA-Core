import { createHash, randomUUID } from 'node:crypto'
import { and, desc, eq, isNull, ne } from 'drizzle-orm'
import { dataQualityNotDuplicateDecisions as decisions } from './schema'
import type { AeraDatabase } from './store'

export type NotDuplicateReason =
  'different_entities' | 'same_name_only' | 'related_but_distinct' | 'manual_review'
export type VerifiedEntityRef = {
  connectionId: string
  entityType: string
  providerId: string
}
export type VerifiedDuplicateCandidate = {
  workspaceId: string
  left: VerifiedEntityRef
  right: VerifiedEntityRef
  /** SHA-256 of authoritative MATERIAL fields for BOTH current records.
   * Caller must recompute this from a trusted provider/snapshot, not the browser. */
  materialHash: string
}
export type NotDuplicateDecision = {
  id: string
  workspaceId: string
  pairHash: string
  materialHash: string
  actorId: string
  reason: NotDuplicateReason
  createdAt: string
  invalidatedAt: string | null
  undoneAt: string | null
  undoneBy: string | null
}

const HEX_SHA256 = /^[a-f0-9]{64}$/
const VALID_REASON: readonly NotDuplicateReason[] = [
  'different_entities',
  'same_name_only',
  'related_but_distinct',
  'manual_review',
]
const ACTIVE = and(isNull(decisions.invalidatedAt), isNull(decisions.undoneAt))
function validateAt(at: string): void {
  if (!Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at)
    throw new Error('Invalid not-duplicate timestamp')
}

/** Canonical pair hash. No plaintext customer IDs or names enter the DB. */
export function verifiedDuplicatePairHash(candidate: VerifiedDuplicateCandidate): string {
  if (!candidate.workspaceId || !HEX_SHA256.test(candidate.materialHash))
    throw new Error('Untrusted duplicate material state')
  const refs = [candidate.left, candidate.right].map((ref) => {
    if (
      ![ref.connectionId, ref.entityType, ref.providerId].every(
        (value) =>
          typeof value === 'string' &&
          value.length > 0 &&
          value.length <= 256 &&
          !/[\u0000-\u001f]/u.test(value),
      )
    )
      throw new Error('Invalid duplicate entity reference')
    return [ref.connectionId, ref.entityType, ref.providerId]
  })
  const canonical = refs.map((ref) => JSON.stringify(ref)).sort()
  if (canonical[0] === canonical[1])
    throw new Error('Duplicate decision requires two distinct records')
  return createHash('sha256')
    .update(JSON.stringify([candidate.workspaceId, ...canonical]))
    .digest('hex')
}

function safeInput(candidate: VerifiedDuplicateCandidate, at: string): string {
  validateAt(at)
  return verifiedDuplicatePairHash(candidate)
}

/**
 * First-party, tenant-isolated, non-provider-writing R10 decision ledger.
 * No HTTP routes are registered here. Only Core trusted snapshot verification
 * may create VerifiedDuplicateCandidate; client supplied material hashes are
 * never sufficient authority to suppress a live duplicate alert.
 */
export class DrizzleNotDuplicateDecisionStore {
  constructor(private readonly db: AeraDatabase) {}

  /** Suppress only the currently verified material state.
   * Material change INVALIDATES the old decision even when a later state reverts. */
  async observe(candidate: VerifiedDuplicateCandidate, at: string): Promise<boolean> {
    const pairHash = safeInput(candidate, at)
    return this.db.transaction(async (tx) => {
      await tx
        .update(decisions)
        .set({ invalidatedAt: at })
        .where(
          and(
            eq(decisions.workspaceId, candidate.workspaceId),
            eq(decisions.pairHash, pairHash),
            ACTIVE,
            ne(decisions.materialHash, candidate.materialHash),
          ),
        )
      const [active] = await tx
        .select({ id: decisions.id })
        .from(decisions)
        .where(
          and(
            eq(decisions.workspaceId, candidate.workspaceId),
            eq(decisions.pairHash, pairHash),
            eq(decisions.materialHash, candidate.materialHash),
            ACTIVE,
          ),
        )
        .limit(1)
      return Boolean(active)
    })
  }

  /** A Core-authorized human may record a verified, exact-state decision.
   * Unique active index prevents simultaneous reviewers creating two decisions. */
  async mark(input: {
    candidate: VerifiedDuplicateCandidate
    actorId: string
    reason: NotDuplicateReason
    canReview: boolean
    at: string
  }): Promise<{ created: boolean; id: string | null }> {
    if (!input.canReview || !input.actorId || !VALID_REASON.includes(input.reason))
      throw new Error('Not-duplicate review permission denied')
    const { candidate, at } = input
    const pairHash = safeInput(candidate, at)
    return this.db.transaction(async (tx) => {
      await tx
        .update(decisions)
        .set({ invalidatedAt: at })
        .where(
          and(
            eq(decisions.workspaceId, candidate.workspaceId),
            eq(decisions.pairHash, pairHash),
            ACTIVE,
            ne(decisions.materialHash, candidate.materialHash),
          ),
        )
      const id = randomUUID()
      const inserted = await tx
        .insert(decisions)
        .values({
          id,
          workspaceId: candidate.workspaceId,
          pairHash,
          materialHash: candidate.materialHash,
          actorId: input.actorId,
          reason: input.reason,
          createdAt: at,
          undoneAt: null,
          undoneBy: null,
          invalidatedAt: null,
        })
        .onConflictDoNothing()
        .returning({ id: decisions.id })
      return { created: inserted.length === 1, id: inserted[0]?.id ?? null }
    })
  }

  /** Undo is first-party and cannot undo another tenant's review. Never deletes audit. */
  async undo(input: {
    workspaceId: string
    decisionId: string
    actorId: string
    canReview: boolean
    at: string
  }): Promise<boolean> {
    if (!input.canReview || !input.workspaceId || !input.actorId || !input.decisionId) return false
    validateAt(input.at)
    const rows = await this.db
      .update(decisions)
      .set({ undoneAt: input.at, undoneBy: input.actorId })
      .where(
        and(
          eq(decisions.workspaceId, input.workspaceId),
          eq(decisions.id, input.decisionId),
          ACTIVE,
        ),
      )
      .returning({ id: decisions.id })
    return rows.length === 1
  }

  async history(
    workspaceId: string,
    candidate: VerifiedDuplicateCandidate,
    canReview: boolean,
  ): Promise<NotDuplicateDecision[]> {
    if (!canReview || workspaceId !== candidate.workspaceId) return []
    const pairHash = verifiedDuplicatePairHash(candidate)
    const rows = await this.db
      .select()
      .from(decisions)
      .where(and(eq(decisions.workspaceId, workspaceId), eq(decisions.pairHash, pairHash)))
      .orderBy(desc(decisions.createdAt))
      .limit(30)
    return rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspaceId,
      pairHash: r.pairHash,
      materialHash: r.materialHash,
      actorId: r.actorId,
      reason: r.reason as NotDuplicateReason,
      createdAt: r.createdAt,
      invalidatedAt: r.invalidatedAt,
      undoneAt: r.undoneAt,
      undoneBy: r.undoneBy,
    }))
  }
}
