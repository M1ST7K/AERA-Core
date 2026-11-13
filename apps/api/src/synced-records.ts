import type { AuthService } from '@aera/auth'
import type { SyncedRecordDto, SyncedRecordObject, SyncedRecordsDto } from '@aera/contracts'
import {
  workspaceRoleHasPermission,
  type CanonicalRecord,
  type CanonicalType,
  type Connection,
} from '@aera/domain'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'
import type { TeamTenantStore } from './team'

/**
 * Read-only view of deals and contacts that arrived from connected sources. They live in the
 * canonical store, not in native records, so the cabinet shows them as a separate list that
 * cannot be edited here. The gate asks for both records.read and analytics.read: the same rows
 * already feed analytics, so this view never shows a member more than they could see there.
 */

const TYPES: Record<SyncedRecordObject, readonly CanonicalType[]> = {
  deal: ['opportunity', 'booking', 'order'],
  contact: ['customer', 'lead'],
}
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100

export type SyncedRecordRoutesDeps = {
  auth: AuthService
  store: TeamTenantStore
}

const invalid = (field: string) =>
  new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [field]: 'INVALID' })

function parseObject(raw: string | undefined): SyncedRecordObject {
  if (raw === undefined || raw === 'deal') return 'deal'
  if (raw === 'contact') return 'contact'
  throw invalid('object')
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_LIMIT
  const limit = Number(raw)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw invalid('limit')
  return limit
}

function parseCursor(raw: string | undefined): number {
  if (!raw) return 0
  const offset = /^\d{1,7}$/.test(raw) ? Number(raw) : NaN
  if (!Number.isInteger(offset)) throw invalid('cursor')
  return offset
}

/** A label that only repeats the source number is not a name; the cabinet shows the number itself. */
function nameOf(record: CanonicalRecord): string | null {
  const label = record.attributes.displayLabel?.trim()
  return label && label !== record.source.providerEntityId ? label : null
}

export function syncedRecordDto(
  record: CanonicalRecord,
  object: SyncedRecordObject,
  connection: Connection | undefined,
  counterparty: CanonicalRecord | undefined = undefined,
): SyncedRecordDto {
  const stage = record.attributes.funnelStage
  const value = record.attributes.expectedValue
  return {
    id: record.id,
    object,
    sourceRecordId: record.source.providerEntityId,
    label: nameOf(record),
    pipeline: stage?.pipelineName ?? null,
    // Raw native status codes are not user-facing; only a named funnel stage is shown.
    stage: stage?.stageName ?? null,
    pipelineId: stage?.pipelineId ?? null,
    stageId: stage?.stageId ?? null,
    state: record.state ?? null,
    expectedValue: value ? { amountMinor: value.amountMinor, currency: value.currency } : null,
    counterparty: counterparty
      ? {
          id: counterparty.id,
          sourceRecordId: counterparty.source.providerEntityId,
          label: nameOf(counterparty),
        }
      : null,
    connection: { id: record.connectionId, name: connection?.displayName ?? record.connectionId },
    occurredAt: record.occurredAt,
    updatedAt: record.updatedAt,
  }
}

export function registerSyncedRecordRoutes(app: Hono<Env>, deps: SyncedRecordRoutesDeps) {
  const gate = async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    for (const permission of ['records.read', 'analytics.read'] as const) {
      if (!workspaceRoleHasPermission(membership.role, permission))
        throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', undefined, permission)
    }
    const repo = await deps.store.forWorkspace(workspaceId)
    if (((await repo.getWorkspace()).status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return repo
  }

  app.get('/workspaces/:workspaceId/records/synced', async (c) => {
    const object = parseObject(c.req.query('object'))
    const limit = parseLimit(c.req.query('limit'))
    const offset = parseCursor(c.req.query('cursor'))
    const repo = await gate(c)
    const [records, connections] = await Promise.all([repo.listRecords(), repo.listConnections()])
    const byId = new Map(connections.map((connection) => [connection.id, connection]))
    const types = TYPES[object]
    const rows = records
      .filter((record) => !record.deleted && types.includes(record.canonicalType))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    const page = rows.slice(offset, offset + limit)
    const next = offset + page.length
    // A deal names its client by the source's own reference, inside the same connection.
    const key = (connectionId: string, type: string, id: string) =>
      `${connectionId}\u0000${type}\u0000${id}`
    const people = new Map<string, CanonicalRecord>()
    if (object === 'deal')
      for (const record of records)
        if (
          !record.deleted &&
          (record.canonicalType === 'customer' || record.canonicalType === 'lead')
        )
          people.set(
            key(
              record.connectionId,
              record.source.providerEntityType,
              record.source.providerEntityId,
            ),
            record,
          )
    const counterpartyOf = (record: CanonicalRecord) => {
      const ref = record.relations.customer
      return ref
        ? people.get(key(record.connectionId, ref.providerEntityType, ref.providerEntityId))
        : undefined
    }
    return c.json<SyncedRecordsDto>({
      object,
      total: rows.length,
      items: page.map((record) =>
        syncedRecordDto(record, object, byId.get(record.connectionId), counterpartyOf(record)),
      ),
      page: { limit, nextCursor: next < rows.length ? String(next) : null },
    })
  })
}
