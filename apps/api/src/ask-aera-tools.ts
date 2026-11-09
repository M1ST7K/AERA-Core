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

/**
 * ADR-024, current-main phase 0: server-owned read-only tools, not a dynamic
 * provider executor. No token, raw document, arbitrary query, write or LLM tool.
 */
export const ASK_READ_TOOLS = {
  'sources.status': 'integrations.read',
  'metrics.snapshot': 'analytics.read',
  'products.sales_coverage': 'analytics.read',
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

export type AskReadToolResult = {
  workspaceId: string
  tool: AskReadTool
  state: 'available' | 'unverified' | 'partial'
  reason: string | null
  sources: SourceSummary[]
  sourceList?: { activeTotal: number; returned: number; truncated: boolean }
  hasMoysklad?: boolean
  metrics?: ReturnType<typeof metricsDto>
  period?: ReturnType<typeof windowFor>['period']
}

const names = Object.keys(ASK_READ_TOOLS) as AskReadTool[]
export function isAskReadTool(value: string): value is AskReadTool {
  return Object.prototype.hasOwnProperty.call(ASK_READ_TOOLS, value)
}

export function permittedAskReadTools(role: WorkspaceRole): Array<{
  id: AskReadTool
  requiredPermission: WorkspacePermission
  state: 'ready' | 'unverified'
}> {
  return names.filter((name) => workspaceRoleHasPermission(role, ASK_READ_TOOLS[name]))
    .map((id) => ({
      id,
      requiredPermission: ASK_READ_TOOLS[id],
      state: id === 'products.sales_coverage' ? 'unverified' : 'ready',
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
 * with analytics.read alone. No provider/archived rows are read by these tools.
 */
export async function runAskReadTool(input: {
  repo: WorkspaceRepository
  role: WorkspaceRole
  tool: AskReadTool
  at?: Date
}): Promise<AskReadToolResult> {
  if (!isAskReadTool(input.tool) ||
      !workspaceRoleHasPermission(input.role, ASK_READ_TOOLS[input.tool]))
    throw new Error('ASK_TOOL_PERMISSION_DENIED')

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
  return {
    workspaceId: input.repo.workspaceId,
    tool: input.tool,
    state: input.tool === 'products.sales_coverage' ? 'unverified'
      : truncated ? 'partial' : 'available',
    reason: input.tool === 'products.sales_coverage'
      ? 'PRODUCT_SALES_POSITIONS_NOT_VERIFIED'
      : truncated ? 'SOURCE_LIST_TRUNCATED' : null,
    sources: visible,
    sourceList: {
      activeTotal: allActive.length,
      returned: visible.length,
      truncated,
    },
    hasMoysklad: allActive.some(providerIdentity),
  }
}
