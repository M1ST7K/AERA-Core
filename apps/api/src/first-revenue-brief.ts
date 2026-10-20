import type { AuditEntry, FirstRevenueBriefLifecycle, FreeAccessLifecycle } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { recordValueEvent } from './value-events'

export type FirstRevenueBriefRepository = Pick<
  WorkspaceRepository,
  'workspaceId' | 'listConnections' | 'listSyncJobs' | 'listRecords' | 'appendAudit' | 'listAudit'
>

const TARGET_TYPE = 'first_revenue_brief'
const TARGET_ID = 'first'
const SYSTEM_ACTOR = 'system'

const GENERATED_ACTION = 'first_revenue_brief_generated' as const
const VIEWED_ACTION = 'first_revenue_brief_viewed' as const
const COMPLETED_SYNC_STATES = new Set(['partial', 'succeeded'])
const PENDING_SYNC_STATES = new Set(['queued', 'running', 'rate_limited'])

function emptyLifecycle(state: 'NOT_READY' | 'SYNCING'): FirstRevenueBriefLifecycle {
  return {
    state,
    eligibleAt: null,
    generatedAt: null,
    firstViewedAt: null,
  }
}

function detailString(entry: AuditEntry | undefined, key: string): string | null {
  const value = entry?.details[key]
  return typeof value === 'string' ? value : null
}

function persistedLifecycle(audit: readonly AuditEntry[]): FirstRevenueBriefLifecycle | null {
  const relevant = audit.filter(
    (entry) => entry.targetType === TARGET_TYPE && entry.targetId === TARGET_ID,
  )
  const generated = relevant.find((entry) => entry.action === GENERATED_ACTION)
  const viewed = relevant.find((entry) => entry.action === VIEWED_ACTION)

  if (viewed) {
    return {
      state: 'VIEWED',
      eligibleAt:
        detailString(generated, 'eligibleAt') ?? detailString(viewed, 'eligibleAt') ?? null,
      generatedAt: generated?.at ?? null,
      firstViewedAt: viewed.at,
    }
  }
  if (generated) {
    return {
      state: 'READY',
      eligibleAt: detailString(generated, 'eligibleAt') ?? generated.at,
      generatedAt: generated.at,
      firstViewedAt: null,
    }
  }
  return null
}

async function appendOnce(
  repo: FirstRevenueBriefRepository,
  entry: Omit<AuditEntry, 'workspaceId'>,
): Promise<void> {
  try {
    await repo.appendAudit(entry)
  } catch (error) {
    const audit = await repo.listAudit()
    const alreadyWritten = audit.some(
      (candidate) =>
        candidate.targetType === entry.targetType &&
        candidate.targetId === entry.targetId &&
        candidate.action === entry.action,
    )
    if (!alreadyWritten) throw error
  }
}

/**
 * Resolves and persists the server-owned First Revenue Brief lifecycle.
 *
 * A connected source alone is insufficient. The first brief becomes READY only after an active
 * business source has both a completed/partial sync and at least one non-deleted canonical record.
 * Once generated, its lifecycle is durable even if the source later disconnects.
 */
export async function ensureFirstRevenueBriefLifecycle(input: {
  repo: FirstRevenueBriefRepository
  at: Date
  freeAccess?: FreeAccessLifecycle
}): Promise<FirstRevenueBriefLifecycle> {
  const existing = persistedLifecycle(await input.repo.listAudit())
  if (existing) {
    if (input.freeAccess && existing.generatedAt)
      await input.freeAccess.recordBriefGenerated(
        input.repo.workspaceId,
        new Date(existing.generatedAt),
      )
    if (input.freeAccess && existing.firstViewedAt)
      await input.freeAccess.recordBriefViewed(
        input.repo.workspaceId,
        new Date(existing.firstViewedAt),
      )
    return existing
  }

  const connections = await input.repo.listConnections()
  const activeBusiness = connections.filter(
    (connection) => connection.kind === 'business' && connection.health.status !== 'disconnected',
  )
  if (activeBusiness.length === 0) return emptyLifecycle('NOT_READY')

  const activeIds = new Set(activeBusiness.map((connection) => connection.id))
  const [jobs, records] = await Promise.all([input.repo.listSyncJobs(), input.repo.listRecords()])
  const relevantJobs = jobs.filter((job) => activeIds.has(job.connectionId))
  const completedSync = relevantJobs.some((job) => COMPLETED_SYNC_STATES.has(job.state))
  const canonicalData = records.some(
    (record) => activeIds.has(record.connectionId) && !record.deleted,
  )

  if (completedSync && canonicalData) {
    const at = input.at.toISOString()
    await appendOnce(input.repo, {
      id: `first_revenue_brief_generated:${input.repo.workspaceId}`,
      actorId: SYSTEM_ACTOR,
      action: GENERATED_ACTION,
      targetType: TARGET_TYPE,
      targetId: TARGET_ID,
      at,
      details: { eligibleAt: at },
    })
    await recordValueEvent(input.repo, {
      actorId: SYSTEM_ACTOR,
      kind: 'FIRST_VALID_SYNC',
      targetType: TARGET_TYPE,
      targetId: TARGET_ID,
      at: input.at,
    })
    await input.freeAccess?.recordBriefGenerated(input.repo.workspaceId, input.at)
    const persisted = persistedLifecycle(await input.repo.listAudit())
    return (
      persisted ?? {
        state: 'READY',
        eligibleAt: at,
        generatedAt: at,
        firstViewedAt: null,
      }
    )
  }

  const pending =
    activeBusiness.some(
      (connection) =>
        connection.health.status === 'syncing' || connection.health.status === 'rate_limited',
    ) || relevantJobs.some((job) => PENDING_SYNC_STATES.has(job.state))

  return emptyLifecycle(pending ? 'SYNCING' : 'NOT_READY')
}

/** Records the first real user view. Calls before READY fail closed and do not advance lifecycle. */
export async function markFirstRevenueBriefViewed(input: {
  repo: FirstRevenueBriefRepository
  actorId: string
  at: Date
  freeAccess?: FreeAccessLifecycle
}): Promise<FirstRevenueBriefLifecycle> {
  const lifecycle = await ensureFirstRevenueBriefLifecycle({
    repo: input.repo,
    at: input.at,
    ...(input.freeAccess ? { freeAccess: input.freeAccess } : {}),
  })
  if (lifecycle.state === 'VIEWED') {
    await input.freeAccess?.recordBriefViewed(input.repo.workspaceId, input.at)
    return lifecycle
  }
  if (lifecycle.state !== 'READY') return lifecycle
  if (input.actorId.trim().length === 0)
    throw new Error('First Revenue Brief view requires actorId')

  const at = input.at.toISOString()
  await appendOnce(input.repo, {
    id: `first_revenue_brief_viewed:${input.repo.workspaceId}`,
    actorId: input.actorId,
    action: VIEWED_ACTION,
    targetType: TARGET_TYPE,
    targetId: TARGET_ID,
    at,
    details: { eligibleAt: lifecycle.eligibleAt },
  })
  await input.freeAccess?.recordBriefViewed(input.repo.workspaceId, input.at)

  return (
    persistedLifecycle(await input.repo.listAudit()) ?? {
      ...lifecycle,
      state: 'VIEWED',
      firstViewedAt: at,
    }
  )
}
