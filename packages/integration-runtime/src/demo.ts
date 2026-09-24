import { aeraTrackingConnector } from '@aera/connector-aera-tracking'
import {
  buildDemoDataset,
  createMockBookingConnector,
  createMockCommerceConnector,
  createMockCrmConnector,
  type DemoDataset,
} from '@aera/connector-mock'
import {
  MVP_ENTITLEMENTS,
  policyFromSuggestions,
  suggestAuthority,
  type RequiredFieldRule,
  type Workspace,
} from '@aera/domain'
import type { IntegrationRuntime } from './runtime'

export const DEMO_WORKSPACE_ID = 'ws_demo'
export const DEMO_USER_ID = 'user_demo_owner'
export const DEMO_CONNECTIONS = {
  crm: 'conn_demo_1',
  commerce: 'conn_demo_2',
  booking: 'conn_demo_3',
  tracking: 'conn_demo_tracking',
} as const

export const DEMO_MAPPINGS = {
  crm: {
    lead: { incoming: 'created', qualified: 'qualified', rejected: 'lost' },
    opportunity: {
      new: 'created',
      negotiation: 'qualified',
      contract: 'committed',
      won: 'completed',
      lost: 'lost',
    },
  },
  commerce: {
    order: {
      NEW: 'created',
      WAITING: 'qualified',
      PAID: 'committed',
      SHIPPED: 'committed',
      DONE: 'completed',
      CANCELLED: 'cancelled',
      RETURNED: 'refunded',
    },
  },
  booking: {
    // "waitlisted" is intentionally left unmapped to demonstrate the Data Quality flow.
    booking: {
      booked: 'committed',
      confirmed: 'committed',
      arrived: 'completed',
      cancelled: 'cancelled',
      no_show: 'lost',
    },
  },
} as const

export const DEMO_COMMERCE_REQUIRED_FIELDS: RequiredFieldRule[] = [
  { providerEntityType: 'payment_in', canonicalType: 'payment', fields: ['sum', 'currency'] },
  { providerEntityType: 'payment_out', canonicalType: 'payment', fields: ['sum', 'currency'] },
]

/**
 * Provisions the clearly-labelled, fictional DEMO workspace (blueprint §82) through the real
 * pipeline: fake providers -> connectors -> ingestion -> canonical records. Nothing on the
 * dashboard is hardcoded.
 */
export async function provisionDemoWorkspace(
  runtime: IntegrationRuntime,
  options: { now: Date; staleBookingHours?: number },
): Promise<{ workspace: Workspace; dataset: DemoDataset }> {
  const workspace: Workspace = {
    id: DEMO_WORKSPACE_ID,
    name: 'Северный Свет (демо)',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
    isDemo: true,
    entitlements: MVP_ENTITLEMENTS,
  }
  await runtime.store.createWorkspace(workspace)
  await runtime.store.addMembership({
    workspaceId: workspace.id,
    userId: DEMO_USER_ID,
    role: 'owner',
  })
  const repo = await runtime.store.forWorkspace(workspace.id)
  const dataset = buildDemoDataset({ now: options.now })
  const actorId = DEMO_USER_ID

  const crm = await runtime.addConnection(repo, {
    id: DEMO_CONNECTIONS.crm,
    connector: createMockCrmConnector(dataset.crm),
    displayName: 'Продажи',
    accountDescriptor: dataset.crm.accountName,
    credentials: { accessToken: 'demo-token', webhookSecret: dataset.crm.webhookSecret },
    actorId,
  })
  const commerce = await runtime.addConnection(repo, {
    id: DEMO_CONNECTIONS.commerce,
    connector: createMockCommerceConnector(dataset.commerce),
    displayName: 'Заказы и оплаты',
    accountDescriptor: dataset.commerce.accountName,
    credentials: { accessToken: 'demo-token', webhookSecret: dataset.commerce.webhookSecret },
    actorId,
  })
  const booking = await runtime.addConnection(repo, {
    id: DEMO_CONNECTIONS.booking,
    connector: createMockBookingConnector(dataset.booking),
    displayName: 'Онлайн-записи',
    accountDescriptor: dataset.booking.accountName,
    credentials: { accessToken: 'demo-token', webhookSecret: dataset.booking.webhookSecret },
    actorId,
  })
  const tracking = await runtime.addConnection(repo, {
    id: DEMO_CONNECTIONS.tracking,
    connector: aeraTrackingConnector,
    kind: 'auxiliary',
    displayName: 'AERA Tracking',
    accountDescriptor: dataset.siteKey,
    credentials: {},
    actorId,
  })

  await runtime.saveMapping(
    repo,
    {
      connectionId: crm.id,
      version: 1,
      createdBy: actorId,
      statusMaps: DEMO_MAPPINGS.crm,
      requiredFields: [
        { providerEntityType: 'deal', canonicalType: 'opportunity', fields: ['status', 'price'] },
      ],
    },
    actorId,
  )
  await runtime.saveMapping(
    repo,
    {
      connectionId: commerce.id,
      version: 1,
      createdBy: actorId,
      statusMaps: DEMO_MAPPINGS.commerce,
      requiredFields: DEMO_COMMERCE_REQUIRED_FIELDS,
    },
    actorId,
  )
  await runtime.saveMapping(
    repo,
    {
      connectionId: booking.id,
      version: 1,
      createdBy: actorId,
      statusMaps: DEMO_MAPPINGS.booking,
      requiredFields: [],
    },
    actorId,
  )

  await repo.saveLinkRule({
    id: 'link_demo_order_deal',
    workspaceId: workspace.id,
    fromConnectionId: commerce.id,
    field: 'external_code',
    toConnectionId: crm.id,
    toProviderEntityType: 'deal',
    method: 'exact_external_id',
  })

  const policy = policyFromSuggestions(workspace.id, suggestAuthority(await repo.listConnections()))
  await repo.saveAuthority({ ...policy, confirmed: true })
  await repo.appendAudit({
    id: 'audit_demo_authority',
    actorId,
    action: 'authority_changed',
    targetType: 'workspace',
    targetId: workspace.id,
    at: options.now.toISOString(),
    details: { version: policy.version, source: 'suggestion_confirmed' },
  })

  for (const connection of [crm, commerce, booking])
    await runtime.sync(repo, connection.id, 'initial')
  await runtime.ingestTracking(repo, tracking.id, dataset.tracking)

  // Demonstrate a stale source: the booking system has not synced for a few hours.
  const staleHours = options.staleBookingHours ?? 3
  if (staleHours > 0) {
    const current = (await repo.getConnection(booking.id))!
    const lastSync = new Date(options.now.getTime() - staleHours * 3_600_000).toISOString()
    await repo.saveConnection({
      ...current,
      health: { ...current.health, lastIncrementalSyncAt: lastSync, lastApiSuccessAt: lastSync },
    })
  }
  return { workspace, dataset }
}
