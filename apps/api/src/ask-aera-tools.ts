import {
  workspaceRoleHasPermission,
  type Connection,
  type WorkspacePermission,
  type WorkspaceRole,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace } from '@aera/semantic-layer'
import { metricsDto } from './present'
import { windowFor } from './telegram-text'
import { isConnectedMoysklad } from './ask-aera-product-coverage'
import type { AskMoyskladScopeReader } from './ask-aera-moysklad-scope'
import type { DrizzleAskMoyskladNativeStore, AskMoyskladNativeRow } from '@aera/db'
import {
  validAskRestResourceArgs,
  type AskRestResourceArgs,
  type AskRestResourceResult,
} from './ask-aera-source-native'
import {
  projectMoyskladNativeRow,
  validMoyskladNativeToolArgs,
  type AskMoyskladNativeToolArgs,
} from './ask-aera-moysklad-native'
import {
  aggregateAskCanonicalRecords,
  askSourceCapabilityInventory,
  validAskRecordAggregateArgs,
  type AskCanonicalAggregate,
  type AskRecordAggregateArgs,
  type AskSourceCapabilityInventory,
} from './ask-aera-data-tools'
import {
  validAskFieldInspectArgs,
  projectAskFieldInspection,
  type AskFieldInspectArgs,
  type AskFieldReadReader,
  type AskFieldInspectionDto,
} from './ask-aera-field-read'

import {
  askCanonicalTimeline,
  validAskTimelineArgs,
  type AskTimelineArgs,
  type AskTimelineResult,
} from './ask-aera-timeline'

/**
 * ADR-024, current-main phase 0: server-owned read-only tools, not a dynamic
 * provider executor. No token, raw document, arbitrary query, write or LLM tool.
 */
export const ASK_READ_TOOLS = {
  'sources.status': 'integrations.read',
  'metrics.snapshot': 'analytics.read',
  'products.sales_coverage': 'analytics.read',
  'sources.capabilities': 'integrations.read',
  'records.aggregate': 'records.read',
  'records.timeline': 'records.read',
  'records.inspect': 'records.read',
  'moysklad.native_inspect': 'records.read',
  'sources.resource_page': 'records.read',
} as const satisfies Record<string, WorkspacePermission>

export type AskReadTool = keyof typeof ASK_READ_TOOLS

type SourceSummary = {
  connectionId: string
  displayName: string
  connectionStatus: string
  declaredCapabilities: string[]
  providerReadVerified: false
  salesPositionsCoverage: 'unknown'
  isMoysklad: boolean
}

type RetailImportEvidence = {
  connectionId: string
  checkedAt: string
  provenance: 'encrypted_moysklad_archive_metadata'
  requiredCollections: string[]
  missingConsentCollections: string[]
  collections: Array<{
    collection: string
    state: string
    storedRows: number
    providerReportedRows: number | null
    complete: false
  }>
  positions: Array<{
    collection: 'retaildemand' | 'retailsalesreturn'
    documentsScheduled: number
    documentsReadToEnd: number
    documentsPending: number
    storedPositionRows: number
    providerPositionsReconciled: false
  }>
  verifiedTopSellers: false
}

const RETAIL_REQUIRED_COLLECTIONS = [
  'product', 'variant', 'retaildemand', 'retailsalesreturn',
] as const

export type AskReadToolResult = {
  workspaceId: string
  tool: AskReadTool
  state: 'available' | 'unverified' | 'partial'
  reason: string | null
  sources: SourceSummary[]
  sourceList?: { activeTotal: number; returned: number; truncated: boolean }
  hasMoysklad?: boolean
  capabilityInventory?: AskSourceCapabilityInventory
  canonicalAggregate?: AskCanonicalAggregate
  canonicalTimeline?: AskTimelineResult
  fieldInspection?: AskFieldInspectionDto
  nativeMoyskladRecord?: AskMoyskladNativeRow
  liveRestResource?: AskRestResourceResult
  retailImportEvidence?: RetailImportEvidence[]
  metrics?: ReturnType<typeof metricsDto>
  period?: ReturnType<typeof windowFor>['period']
}

const names = Object.keys(ASK_READ_TOOLS) as AskReadTool[]
export function isAskReadTool(value: string): value is AskReadTool {
  return Object.prototype.hasOwnProperty.call(ASK_READ_TOOLS, value)
}

/**
 * Compound permissions cannot be reduced to a single role permission.
 * In particular, records.read alone must never enumerate integration data.
 */
export function canRunAskReadTool(role: WorkspaceRole, tool: AskReadTool): boolean {
  return workspaceRoleHasPermission(role, ASK_READ_TOOLS[tool]) &&
    (!['records.inspect', 'moysklad.native_inspect', 'sources.resource_page'].includes(tool) || (
      role === 'owner' &&
      workspaceRoleHasPermission(role, 'integrations.manage'))) &&
    (!['records.aggregate', 'records.timeline', 'records.inspect', 'moysklad.native_inspect', 'sources.resource_page'].includes(tool) || (
      workspaceRoleHasPermission(role, 'analytics.read') &&
      workspaceRoleHasPermission(role, 'integrations.read')))
}

export function permittedAskReadTools(role: WorkspaceRole): Array<{
  id: AskReadTool
  requiredPermission: WorkspacePermission
  state: 'ready' | 'unverified'
}> {
  return names.filter((name) => canRunAskReadTool(role, name))
    .map((id) => ({
      id,
      requiredPermission: ASK_READ_TOOLS[id],
      state: id === 'products.sales_coverage' || id === 'sources.capabilities' ||
        id === 'records.aggregate' || id === 'records.timeline' ||
        id === 'records.inspect' || id === 'moysklad.native_inspect' || id === 'sources.resource_page'
          ? 'unverified' : 'ready',
    }))
}

function providerIdentity(connection: Connection): boolean {
  return isConnectedMoysklad(connection)
}

function safeSource(connection: Connection): SourceSummary {
  return {
    connectionId: connection.id,
    displayName: connection.displayName,
    connectionStatus: connection.health.status,
    declaredCapabilities: Object.entries(connection.capabilities)
      .filter(([key, value]) => key !== 'writeBack' && value === true)
      .map(([key]) => key)
      .sort(),
    providerReadVerified: false,
    salesPositionsCoverage: 'unknown',
    isMoysklad: providerIdentity(connection),
  }
}

/** All results are tenant/role scoped. Source identities are not exposed to a role
 * with analytics.read alone. Only bounded archive metadata is read; no provider/archived plaintext rows are exposed.
 */
export async function runAskReadTool(input: {
  repo: WorkspaceRepository
  role: WorkspaceRole
  tool: AskReadTool
  /** Server-resolved actor, never a client-provided parameter. */
  actorId?: string
  at?: Date
  scopeReader?: AskMoyskladScopeReader
  args?: AskRecordAggregateArgs
  timelineArgs?: AskTimelineArgs
  fieldArgs?: AskFieldInspectArgs
  fieldReader?: AskFieldReadReader
  nativeMoyskladArgs?: AskMoyskladNativeToolArgs
  nativeMoyskladReader?: Pick<DrizzleAskMoyskladNativeStore, 'inspect'>
  liveRestArgs?: AskRestResourceArgs
  liveRestReader?: (input: {
    repo: WorkspaceRepository
    actorId: string
    args: AskRestResourceArgs
  }) => Promise<AskRestResourceResult>
  sourceAfter?: string
}): Promise<AskReadToolResult> {
  if (!isAskReadTool(input.tool) || !canRunAskReadTool(input.role, input.tool))
    throw new Error('ASK_TOOL_PERMISSION_DENIED')
  if (input.tool !== 'records.aggregate' && input.args !== undefined)
    throw new Error('ASK_TOOL_ARGUMENTS_NOT_ALLOWED')
  if (input.tool !== 'records.timeline' && input.timelineArgs !== undefined)
    throw new Error('ASK_TOOL_TIMELINE_ARGUMENTS_NOT_ALLOWED')
  if (input.tool !== 'records.inspect' && input.fieldArgs !== undefined)
    throw new Error('ASK_TOOL_FIELD_ARGUMENTS_NOT_ALLOWED')
  if (input.tool !== 'moysklad.native_inspect' &&
      input.nativeMoyskladArgs !== undefined)
    throw new Error('ASK_TOOL_MOYSKLAD_ARGUMENTS_NOT_ALLOWED')
  if (input.tool !== 'sources.resource_page' &&
      input.liveRestArgs !== undefined)
    throw new Error('ASK_TOOL_REST_ARGUMENTS_NOT_ALLOWED')
  if (input.tool === 'sources.resource_page' &&
      !validAskRestResourceArgs(input.liveRestArgs))
    throw new Error('ASK_TOOL_REST_ARGUMENTS_INVALID')
  if (input.tool === 'moysklad.native_inspect' &&
      !validMoyskladNativeToolArgs(input.nativeMoyskladArgs))
    throw new Error('ASK_TOOL_MOYSKLAD_ARGUMENTS_INVALID')
  if (input.tool === 'records.inspect' &&
      !validAskFieldInspectArgs(input.fieldArgs))
    throw new Error('ASK_TOOL_FIELD_ARGUMENTS_INVALID')
  if (input.tool === 'records.timeline' &&
      !validAskTimelineArgs(input.timelineArgs ?? {}))
    throw new Error('ASK_TOOL_TIMELINE_ARGUMENTS_INVALID')
  if (input.sourceAfter !== undefined &&
      (input.tool !== 'sources.capabilities' ||
       !/^[A-Za-z0-9_-]{1,128}$/.test(input.sourceAfter)))
    throw new Error('ASK_TOOL_SOURCE_CURSOR_INVALID')
  if (input.tool === 'records.aggregate' && !validAskRecordAggregateArgs(input.args ?? {}))
    throw new Error('ASK_TOOL_ARGUMENTS_INVALID')

  if (input.tool === 'sources.capabilities') {
    const connections = await input.repo.listConnections()
    const capabilityInventory = askSourceCapabilityInventory(
      input.repo.workspaceId, connections, input.sourceAfter,
    )
    return {
      workspaceId: input.repo.workspaceId,
      tool: input.tool,
      state: capabilityInventory.state,
      reason: 'PROVIDER_AND_FIELD_RIGHTS_NOT_VERIFIED',
      sources: [],
      capabilityInventory,
    }
  }

  if (input.tool === 'records.aggregate') {
    const canonicalAggregate = await aggregateAskCanonicalRecords({
      repo: input.repo,
      at: input.at ?? new Date(),
      args: input.args ?? {},
    })
    return {
      workspaceId: input.repo.workspaceId,
      tool: input.tool,
      state: canonicalAggregate.state,
      reason: canonicalAggregate.reason,
      sources: [],
      canonicalAggregate,
    }
  }

  if (input.tool === 'records.timeline') {
    const canonicalTimeline = await askCanonicalTimeline({
      repo: input.repo, at: input.at ?? new Date(),
      args: input.timelineArgs ?? {},
    })
    return {
      workspaceId: input.repo.workspaceId,
      tool: input.tool,
      state: canonicalTimeline.state,
      reason: canonicalTimeline.reason,
      sources: [],
      canonicalTimeline,
    }
  }

  if (input.tool === 'records.inspect') {
    if (!input.actorId) throw new Error('ASK_FIELD_ACTOR_MISSING')
    // Only an explicit owner-granted, first-party field set can be opened.
    // There is no direct provider GET and no model, MCP or write delegation.
    if (!input.fieldReader) return {
      workspaceId: input.repo.workspaceId, tool: input.tool,
      state: 'unverified', reason: 'FIELD_CONSENT_READER_UNAVAILABLE', sources: [],
    }
    const fields = input.fieldArgs!
    const fieldInspection = await input.fieldReader.inspect({
      workspaceId: input.repo.workspaceId,
      actorId: input.actorId,
      connectionId: fields.connectionId,
      canonicalType: fields.canonicalType,
      recordId: fields.recordId,
      requestedFields: fields.fields,
      at: (input.at ?? new Date()).toISOString(),
    })
    return {
      workspaceId: input.repo.workspaceId, tool: input.tool,
      state: 'unverified',
      reason: fieldInspection
        ? 'STORED_FIELDS_ONLY_PROVIDER_SCOPE_UNVERIFIED'
        : 'CONSENT_OR_RECORD_UNAVAILABLE',
      sources: [],
      ...(fieldInspection ? {
        fieldInspection: projectAskFieldInspection(fieldInspection, input.fieldArgs!),
      } : {}),
    }
  }

  if (input.tool === 'moysklad.native_inspect') {
    if (!input.actorId) throw new Error('ASK_NATIVE_ACTOR_MISSING')
    if (!input.nativeMoyskladReader) return {
      workspaceId: input.repo.workspaceId, tool: input.tool,
      state: 'unverified', reason: 'MOYSKLAD_NATIVE_ARCHIVE_DISABLED', sources: [],
    }
    const args = input.nativeMoyskladArgs!
    const row = await input.nativeMoyskladReader.inspect({
      workspaceId: input.repo.workspaceId,
      actorId: input.actorId,
      connectionId: args.connectionId,
      collection: args.collection,
      providerId: args.providerId,
      fields: args.fields,
      ...(args.documentId ? { documentId: args.documentId } : {}),
      at: (input.at ?? new Date()).toISOString(),
    })
    return {
      workspaceId: input.repo.workspaceId,
      tool: input.tool,
      state: 'unverified',
      reason: row
        ? 'STORED_NATIVE_FIELDS_ONLY_PROVIDER_SCOPE_UNVERIFIED'
        : 'CONSENT_OR_ARCHIVED_RECORD_UNAVAILABLE',
      sources: [],
      ...(row ? {
        nativeMoyskladRecord: projectMoyskladNativeRow(row, args),
      } : {}),
    }
  }

  if (input.tool === 'sources.resource_page') {
    if (!input.actorId) throw new Error('ASK_REST_ACTOR_MISSING')
    if (!input.liveRestReader) return {
      workspaceId: input.repo.workspaceId,
      tool: input.tool, state: 'unverified',
      reason: 'REST_NATIVE_READ_NOT_ENABLED',
      sources: [],
    }
    const liveRestResource = await input.liveRestReader({
      repo: input.repo, actorId: input.actorId,
      args: input.liveRestArgs!,
    })
    if (liveRestResource.workspaceId !== input.repo.workspaceId ||
        liveRestResource.connectionId !== input.liveRestArgs!.connectionId ||
        liveRestResource.resourceKey !== input.liveRestArgs!.resourceKey)
      throw new Error('ASK_SOURCE_RESOURCE_SCOPE_VIOLATION')
    return {
      workspaceId: input.repo.workspaceId, tool: input.tool,
      // The common tool state expresses source truth, not provider HTTP codes.
      // Detailed provider denial/rate/unknown lives in the typed live result.
      state: 'unverified',
      reason: liveRestResource.reason,
      sources: [],
      liveRestResource,
    }
  }

  if (input.tool === 'metrics.snapshot') {
    const at = input.at ?? new Date()
    const workspace = await input.repo.getWorkspace()
    const window = windowFor(at, 30, workspace.entitlements.historyDays)
    const analysis = await analyzeWorkspace(input.repo, {
      period: window.period, comparison: window.comparison, now: at,
    })
    return {
      workspaceId: input.repo.workspaceId,
      tool: input.tool,
      state: 'available',
      reason: null,
      sources: [],
      period: window.period,
      metrics: metricsDto(analysis, [
        'verified_paid_revenue',
        'refunded_revenue',
        'net_verified_revenue',
        'completed_outcomes',
        'customers',
        'avg_verified_revenue_per_completed',
      ]),
    }
  }

  // Do not even enumerate sources without integrations.read.
  if (!workspaceRoleHasPermission(input.role, 'integrations.read'))
    return {
      workspaceId: input.repo.workspaceId,
      tool: input.tool,
      state: 'unverified',
      reason: 'SOURCE_ACCESS_NOT_GRANTED',
      sources: [],
    }

  const allActive = (await input.repo.listConnections())
    .filter((connection) =>
      connection.workspaceId === input.repo.workspaceId &&
      connection.health.status !== 'disconnected',
    )
    .sort((x, y) => x.id.localeCompare(y.id))
  const visible = allActive.slice(0, 50).map(safeSource)
  const truncated = allActive.length > visible.length
  const moysklad = allActive.filter(providerIdentity)
  let reason: string | null = truncated ? 'SOURCE_LIST_TRUNCATED' : null
  let retailImportEvidence: RetailImportEvidence[] | undefined
  if (input.tool === 'products.sales_coverage') {
    // The role and tenant are checked before any archive access. Consent is
    // further checked by the store on every retail position aggregate.
    reason = 'PRODUCT_SALES_POSITIONS_NOT_VERIFIED'
    if (moysklad.length === 0) reason = 'MOYSKLAD_NOT_CONNECTED'
    else if (moysklad.length > 1) reason = 'MULTIPLE_MOYSKLAD_CONNECTIONS'
    else if (input.role !== 'owner' ||
             !workspaceRoleHasPermission(input.role, 'integrations.manage'))
      reason = 'OWNER_ARCHIVE_INSPECTION_REQUIRED'
    else if (!input.scopeReader?.retailPositionCoverage)
      reason = 'ARCHIVE_POSITION_COVERAGE_READER_UNAVAILABLE'
    else {
      const reader = input.scopeReader
      const identity = {
        workspaceId: input.repo.workspaceId,
        connectionId: moysklad[0]!.id,
      }
      const at = (input.at ?? new Date()).toISOString()
      const grant = await reader.grantSummary({ ...identity, at })
      if (!grant) reason = 'OWNER_ARCHIVE_CONSENT_MISSING'
      else {
        const missingConsentCollections = RETAIL_REQUIRED_COLLECTIONS
          .filter((collection) => !grant.collections.includes(collection))
        const allowed = RETAIL_REQUIRED_COLLECTIONS
          .filter((collection) => grant.collections.includes(collection))
        const collections: RetailImportEvidence['collections'] = []
        for (const collection of allowed) {
          const status = await reader.coverage({ ...identity, collection })
          collections.push({
            collection,
            state: status.state,
            storedRows: status.storedCount,
            providerReportedRows: status.reportedTotal,
            complete: false,
          })
        }
        const positions: RetailImportEvidence['positions'] = []
        let revoked = false
        for (const collection of ['retaildemand', 'retailsalesreturn'] as const) {
          if (!grant.collections.includes(collection)) continue
          const result = await reader.retailPositionCoverage!({ ...identity, collection, at })
          if (!result) { revoked = true; break }
          positions.push({ collection, ...result })
        }
        // A permission can expire or be replaced while a slow DB aggregate is
        // running. Do not release even metadata from the previous owner grant.
        const latest = await reader.grantSummary({
          ...identity, at: new Date().toISOString(),
        })
        if (revoked || !latest ||
            latest.approvedAt !== grant.approvedAt ||
            latest.expiresAt !== grant.expiresAt ||
            latest.collections.length !== grant.collections.length ||
            latest.collections.some((value, i) => value !== grant.collections[i]))
          reason = 'ARCHIVE_GRANT_CHANGED_DURING_READ'
        else {
          retailImportEvidence = [{
            ...identity,
            checkedAt: at,
            provenance: 'encrypted_moysklad_archive_metadata',
            requiredCollections: [...RETAIL_REQUIRED_COLLECTIONS],
            missingConsentCollections,
            collections,
            positions,
            verifiedTopSellers: false,
          }]
          reason = missingConsentCollections.length > 0
            ? 'ARCHIVE_COLLECTIONS_NOT_GRANTED'
            : positions.some((value) => value.documentsPending > 0 ||
                value.documentsScheduled === 0)
              ? 'RETAIL_POSITIONS_NOT_FULLY_IMPORTED'
              : 'PRODUCT_SALES_RECONCILIATION_NOT_VERIFIED'
        }
      }
    }
  }
  return {
    workspaceId: input.repo.workspaceId,
    tool: input.tool,
    state: input.tool === 'products.sales_coverage' ? 'unverified'
      : truncated ? 'partial' : 'available',
    reason,
    sources: visible,
    sourceList: {
      activeTotal: allActive.length,
      returned: visible.length,
      truncated,
    },
    hasMoysklad: moysklad.length > 0,
    ...(retailImportEvidence ? { retailImportEvidence } : {}),
  }
}
