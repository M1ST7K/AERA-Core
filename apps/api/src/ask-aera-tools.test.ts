import { defineCapabilities, type Connection } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { describe, expect, it, vi } from 'vitest'
import { parseRestConfig, REST_CONNECTOR_KEY } from '@aera/connector-rest'
import {
  ASK_READ_TOOLS,
  isAskReadTool,
  permittedAskReadTools,
  runAskReadTool,
} from './ask-aera-tools'

const parsed = parseRestConfig({
  baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
  template: 'moysklad',
  auth: { kind: 'bearer' },
  resources: [
    { key: 'products', entityType: 'product_or_service', path: '/entity/product', idPath: 'id' },
  ],
})
if (!parsed.ok) throw new Error('Invalid MoySklad REST fixture')

const connection = {
  id: 'conn_1',
  workspaceId: 'ws_1',
  kind: 'business',
  position: 1,
  providerKey: REST_CONNECTOR_KEY,
  providerVersion: '1',
  displayName: 'Private CRM name',
  accountDescriptor: 'private',
  category: 'erp',
  capabilities: defineCapabilities({ products: true, orders: true }),
  health: { status: 'healthy', errorCount: 0 },
  createdAt: '2026-11-01T00:00:00.000Z',
  config: parsed.value,
} as Connection

function fixture(connections: Connection[] = [connection]) {
  const listConnections = vi.fn(async () => connections)
  const listRecords = vi.fn(async () => {
    throw new Error('Archive access forbidden')
  })
  const repo = {
    workspaceId: 'ws_1',
    listConnections,
    listRecords,
  } as unknown as WorkspaceRepository
  return { repo, listConnections, listRecords }
}

describe('ADR-024 current-main ASK read-only phase 0', () => {
  it('declares only read tools; prototype and write APIs cannot be invoked', () => {
    expect(Object.keys(ASK_READ_TOOLS)).toEqual([
      'sources.status',
      'metrics.snapshot',
      'products.sales_coverage',
      'sources.capabilities',
      'records.aggregate',
      'records.timeline',
      'records.inspect',
      'moysklad.native_inspect',
      'sources.resource_page',
    ])
    expect(isAskReadTool('sources.status')).toBe(true)
    for (const id of ['__proto__', 'constructor', 'provider.write', 'moysklad.sales_preview']) {
      expect(isAskReadTool(id)).toBe(false)
    }
    expect(permittedAskReadTools('owner').map((x) => x.id)).toEqual(Object.keys(ASK_READ_TOOLS))
    expect(permittedAskReadTools('member').map((x) => x.id)).not.toContain('sources.status')
  })

  it('never enumerates connections for a member lacking integrations.read', async () => {
    const f = fixture()
    await expect(
      runAskReadTool({ repo: f.repo, role: 'member', tool: 'sources.status' }),
    ).rejects.toThrow('ASK_TOOL_PERMISSION_DENIED')
    const result = await runAskReadTool({
      repo: f.repo,
      role: 'member',
      tool: 'products.sales_coverage',
    })
    expect(result).toMatchObject({
      state: 'unverified',
      sources: [],
      reason: 'SOURCE_ACCESS_NOT_GRANTED',
    })
    expect(f.listConnections).not.toHaveBeenCalled()
    expect(f.listRecords).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toContain('Private CRM name')
  })

  it('never presents healthy metadata as verified product-level sales', async () => {
    const f = fixture()
    const value = await runAskReadTool({
      repo: f.repo,
      role: 'owner',
      tool: 'products.sales_coverage',
    })
    expect(value).toMatchObject({
      state: 'unverified',
      reason: 'ARCHIVE_POSITION_COVERAGE_READER_UNAVAILABLE',
      hasMoysklad: true,
      sources: [
        { connectionId: 'conn_1', providerReadVerified: false, salesPositionsCoverage: 'unknown' },
      ],
    })
    expect(JSON.stringify(value)).not.toContain('private')
    expect(f.listRecords).not.toHaveBeenCalled()
  })

  it('filters out-of-tenant and disconnected sources before counting or displaying', async () => {
    const f = fixture([
      { ...connection, id: 'foreign', workspaceId: 'other' },
      { ...connection, id: 'off', health: { status: 'disconnected', errorCount: 0 } },
      connection,
    ])
    const value = await runAskReadTool({ repo: f.repo, role: 'owner', tool: 'sources.status' })
    expect(value.sources.map((x) => x.connectionId)).toEqual(['conn_1'])
    expect(value.sourceList?.activeTotal).toBe(1)
  })

  it('detects relevant sources even beyond the 50-item response cap', async () => {
    const connections = Array.from({ length: 51 }, (_, i) => ({
      ...connection,
      id: i === 50 ? 'z_moysklad' : 'a_' + String(i).padStart(2, '0'),
      config: i === 50 ? (connection.config ?? {}) : { template: 'generic-rest' },
    }))
    const f = fixture(connections)
    const value = await runAskReadTool({ repo: f.repo, role: 'owner', tool: 'sources.status' })
    expect(value.state).toBe('partial')
    expect(value.sourceList).toEqual({ activeTotal: 51, returned: 50, truncated: true })
    expect(value.hasMoysklad).toBe(true)
    expect(value.sources).toHaveLength(50)
  })
})
