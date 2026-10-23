import { createPgliteDb, DrizzleTenantStore } from '@aera/db'
import { MVP_ENTITLEMENTS, type Workspace } from '@aera/domain'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import { afterAll, describe, expect, it } from 'vitest'

const NOW = '2026-10-22T12:00:00.000Z'

function workspace(id: string): Workspace {
  return {
    id,
    name: id,
    status: 'active',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
    isDemo: false,
    entitlements: MVP_ENTITLEMENTS,
    expectedBusinessSources: 1,
  }
}

async function roundTrip(store: TenantStore) {
  await store.createOwnedWorkspace(workspace('ws_life'), 'owner')
  await store.createOwnedWorkspace(workspace('ws_other'), 'owner')
  const repo = await store.forWorkspace('ws_life')
  const other = await store.forWorkspace('ws_other')
  await repo.customerLifecycle.saveSubject({
    id: 'sub_1',
    displayName: 'Pro',
    attributes: { plan: 'pro' },
    updatedAt: NOW,
  })
  await repo.customerLifecycle.saveSegment({
    id: 'seg_1',
    name: 'Pro',
    mode: 'dynamic',
    rules: { op: 'eq', field: 'plan', value: 'pro' },
    updatedAt: NOW,
  })
  await repo.customerLifecycle.replaceMembers('seg_1', [
    { segmentId: 'seg_1', subjectId: 'sub_1', ruleId: 'rule', evaluatedAt: NOW },
  ])
  await repo.customerLifecycle.saveResource({
    id: 'mail_1',
    kind: 'marketing_email',
    name: 'October',
    status: 'draft',
    updatedAt: NOW,
    formId: null,
    parentId: null,
    variantKey: null,
    goal: null,
    budgetMinor: null,
    currency: null,
    channel: null,
    skill: null,
    capacity: null,
    durationSeconds: null,
    body: 'Hello',
    tokens: ['first_name'],
    assets: null,
    periodStart: null,
    periodEnd: null,
    coverageBps: null,
    source: null,
    publishState: null,
  })
  await repo.customerLifecycle.saveEffect({
    id: 'eff_1',
    resourceId: 'mail_1',
    action: 'marketing_email.send',
    idempotencyKey: '11111111-1111-4111-8111-111111111111',
    status: 'queued',
    confirmation: 'SEND',
    actorId: 'owner',
    auditId: 'aud_1',
    providerEventId: null,
    createdAt: NOW,
  })
  await repo.customerLifecycle.saveFeedback({
    id: 'fb_1',
    kind: 'nps',
    score: 40,
    ticketId: null,
    subjectId: 'sub_1',
    respondedAt: NOW,
  })
  await other.customerLifecycle.saveResource({
    id: 'mail_other',
    kind: 'marketing_email',
    name: 'Hidden',
    status: 'draft',
    updatedAt: NOW,
    formId: null,
    parentId: null,
    variantKey: null,
    goal: null,
    budgetMinor: null,
    currency: null,
    channel: null,
    skill: null,
    capacity: null,
    durationSeconds: null,
    body: null,
    tokens: null,
    assets: null,
    periodStart: null,
    periodEnd: null,
    coverageBps: null,
    source: null,
    publishState: null,
  })
  const members = await repo.customerLifecycle.listMembers('seg_1')
  const resources = await repo.customerLifecycle.listResources()
  const effect = await repo.customerLifecycle.findEffect('11111111-1111-4111-8111-111111111111')
  const feedback = await repo.customerLifecycle.listFeedback()
  return {
    members: members.map((member) => member.subjectId),
    resources: resources.map((resource) => resource.id).sort(),
    effect: effect?.status ?? null,
    scores: feedback.map((item) => item.score),
  }
}

describe('customer lifecycle store parity', () => {
  let close: (() => Promise<void>) | undefined

  afterAll(async () => {
    await close?.()
  })

  it('memory and postgres agree, and a workspace cannot see another tenant', async () => {
    const pg = await createPgliteDb()
    close = pg.close
    const memory = await roundTrip(new MemoryTenantStore())
    const postgres = await roundTrip(new DrizzleTenantStore(pg.db))
    expect(postgres).toEqual(memory)
    expect(memory).toEqual({
      members: ['sub_1'],
      resources: ['mail_1'],
      effect: 'queued',
      scores: [40],
    })
  })
})
