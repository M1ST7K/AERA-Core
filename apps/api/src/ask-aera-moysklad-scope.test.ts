import { describe, expect, it, vi } from 'vitest'
import { parseRestConfig } from '@aera/connector-rest'
import type { Connection } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { answerWorkspaceQuestion } from './ask-aera'
import { moyskladScopeQuestion, type AskMoyskladScopeReader } from './ask-aera-moysklad-scope'

const at = new Date('2026-11-07T10:00:00.000Z')
const parsed = parseRestConfig({
  baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
  template: 'moysklad',
  auth: { kind: 'bearer' },
  resources: [{ key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id' }],
})
if (!parsed.ok) throw new Error('invalid fixture')
const source = {
  id: 'conn_1',
  workspaceId: 'ws_1',
  providerKey: 'rest-api',
  displayName: 'MoySklad',
  config: parsed.value,
  health: { status: 'healthy' },
} as unknown as Connection
const grant = {
  collections: ['customerorder', 'product', 'retaildemand', 'retailsalesreturn'],
  approvedAt: '2026-11-06T10:00:00.000Z',
  expiresAt: '2026-11-30T10:00:00.000Z',
}

function setup() {
  const listConnections = vi.fn(async () => [source])
  const grantSummary = vi.fn(async () => grant as typeof grant | null)
  const coverage = vi.fn(async ({ collection }: { collection: string }) => ({
    state: 'page_exhausted_unverified',
    storedCount: collection === 'product' ? 186 : 4,
    reportedTotal: collection === 'product' ? 186 : 4,
  }))
  const reader = { grantSummary, coverage } as unknown as AskMoyskladScopeReader
  const appendAudit = vi.fn(async () => {})
  const repo = {
    workspaceId: 'ws_1',
    listConnections,
    appendAudit,
  } as unknown as WorkspaceRepository
  const ask = (message: string, actorRole: 'owner' | 'member' = 'owner') =>
    answerWorkspaceQuestion({
      repo,
      message,
      locale: 'ru',
      at,
      actorRole,
      actorId: 'u1',
      scopeReader: reader,
      aiRequests: {
        consume: () => {
          throw new Error('ASK quota must not be spent')
        },
      } as never,
    })
  return { ask, listConnections, grantSummary, coverage }
}

describe('ASK permission-aware MoySklad grant and coverage', () => {
  it('classifies explicit scope questions without hijacking general questions', () => {
    expect(moyskladScopeQuestion('Какие разрешения я дал МойСклад?')).toBe('permissions')
    expect(moyskladScopeQuestion('Почему AERA не видит все разрешения из моего склада?')).toBe(
      'permissions',
    )
    expect(moyskladScopeQuestion('Что загружено из MoySklad?')).toBe('coverage')
    expect(moyskladScopeQuestion('Какие товары продаются лучше всего?')).toBeNull()
    // Multi-source audits used to be hijacked by the MoySklad consent shortcut.
    expect(
      moyskladScopeQuestion(
        'Проверь Airtable, МойСклад, Яндекс Метрика и Яндекс Директ: доступ, ошибки, данные, синхронизация',
      ),
    ).toBeNull()
    expect(
      moyskladScopeQuestion(
        'Check MoySklad and Google Analytics access, sync and imported records',
      ),
    ).toBeNull()
    // The owner-only, metadata-only MoySklad question must still work in isolation.
    expect(moyskladScopeQuestion('Что загружено из МойСклад?')).toBe('coverage')
  })

  it('answers a multi-provider source audit with tenant-scoped stored facts, not MoySklad-only permission text', async () => {
    const airtable = {
      ...source,
      id: 'conn_airtable',
      displayName: 'Airtable · Клиенты',
      config: { template: 'airtable' },
      health: {
        status: 'action_required',
        errorCount: 1,
        lastErrorCode: 'MAPPING_REQUIRED',
        lastIncrementalSyncAt: '2026-11-07T11:00:00.000Z',
      },
    } as unknown as Connection
    const metrica = {
      ...source,
      id: 'conn_metrica',
      displayName: 'Яндекс Метрика',
      health: { status: 'degraded', errorCount: 1, lastErrorCode: 'SYNC_SCAN_INCOMPLETE' },
    } as unknown as Connection
    const repo = {
      workspaceId: 'ws_1',
      listConnections: vi.fn(async () => [source, airtable, metrica]),
      listRecords: vi.fn(async () => [
        {
          id: 'customer_1',
          workspaceId: 'ws_1',
          connectionId: 'conn_airtable',
          canonicalType: 'customer',
          deleted: false,
          attributes: { displayLabel: 'PRIVATE CUSTOMER NAME' },
          source: { providerEntityType: 'records', providerEntityId: 'SECRET_RAW_ID' },
        },
        {
          id: 'foreign_1',
          workspaceId: 'foreign_workspace',
          connectionId: 'conn_airtable',
          canonicalType: 'payment',
          deleted: false,
          attributes: {},
        },
      ]),
      appendAudit: vi.fn(async () => {}),
    } as unknown as WorkspaceRepository
    const response = await answerWorkspaceQuestion({
      repo,
      locale: 'ru',
      at,
      actorRole: 'owner',
      message:
        'Проверь источники Airtable, МойСклад и Яндекс Метрика: доступ, данные, ошибки и синхронизацию',
      aiRequests: {
        consume: () => {
          throw new Error('source summary must not call AI')
        },
      } as never,
    })
    expect(response.state).toBe('answered')
    if (response.state !== 'answered') return
    expect(response.response.kind).toBe('sources')
    expect(response.response.answer).toContain('source_id="conn_airtable"')
    expect(response.response.answer).toContain('stored_active=1 types=[customer:1]')
    expect(response.response.answer).toContain('last_sync=2026-11-07T11:00:00.000Z')
    expect(response.response.answer).toContain('last_error=MAPPING_REQUIRED')
    expect(response.response.answer).toContain('source_id="conn_metrica"')
    expect(response.response.answer).not.toContain('PRIVATE CUSTOMER NAME')
    expect(response.response.answer).not.toContain('SECRET_RAW_ID')
    expect(response.response.answer).not.toContain('types=[payment:1]')
    expect(response.response.answer).not.toContain('Страницы прочитаны до конца')
  })

  it('does not read or expose canonical source inventories to a role without integrations.read', async () => {
    const listRecords = vi.fn(async () => {
      throw new Error('member must not read source inventory')
    })
    const listConnections = vi.fn(async () => [source])
    const repo = {
      workspaceId: 'ws_1',
      listConnections,
      listRecords,
    } as unknown as WorkspaceRepository
    const response = await answerWorkspaceQuestion({
      repo,
      locale: 'ru',
      at,
      actorRole: 'member',
      message: 'Какие источники подключены? Покажи данные, ошибки, синхронизацию',
    })
    expect(response.state).toBe('answered')
    if (response.state !== 'answered') return
    expect(response.response.kind).toBe('sources')
    expect(response.response.sources).toEqual([])
    expect(response.response.answer).toContain('Нет права')
    expect(response.response.answer).not.toContain('MoySklad')
    expect(response.response.answer).not.toContain('stored_active=')
    expect(listConnections).not.toHaveBeenCalled()
    expect(listRecords).not.toHaveBeenCalled()
  })

  it('reports the actual owner consent without inventing provider-token permissions', async () => {
    const h = setup()
    const response = await h.ask('Какие разрешения МойСклад видит AERA?')
    expect(response.state).toBe('answered')
    if (response.state !== 'answered') return
    expect(response.response).toMatchObject({ kind: 'open', recognized: true, aiRequests: null })
    expect(response.response.sources).toEqual([expect.objectContaining({ id: 'conn_1' })])
    expect(response.response.answer).toContain('4 категорий')
    expect(response.response.answer).toContain(
      'customerorder, product, retaildemand, retailsalesreturn',
    )
    expect(response.response.answer).toContain('не доказательство всех прав токена')
    expect(h.grantSummary).toHaveBeenCalledTimes(2)
    expect(h.coverage).not.toHaveBeenCalled()
  })

  it('shows stored counts while correctly marking exhausted pages as unverified', async () => {
    const h = setup()
    const response = await h.ask('Что загружено из МойСклад, как идет синхронизация?')
    expect(response.state).toBe('answered')
    if (response.state !== 'answered') return
    expect(response.response.answer).toContain('Страницы прочитаны до конца для 4 из 4')
    expect(response.response.answer).toContain('product=186/186')
    expect(response.response.answer).toContain('не подтверждает независимую сверку')
    expect(h.coverage).toHaveBeenCalledTimes(4)
  })

  it('does not read the source or grant for a non-owner', async () => {
    const h = setup()
    const response = await h.ask('Какие права из МойСклад доступны?', 'member')
    expect(response.state).toBe('answered')
    if (response.state !== 'answered') return
    expect(response.response.sources).toEqual([])
    expect(response.response.answer).toContain('только владелец')
    expect(h.listConnections).not.toHaveBeenCalled()
    expect(h.grantSummary).not.toHaveBeenCalled()
  })

  it('hides all scoped metadata after a racing revoke', async () => {
    const h = setup()
    h.grantSummary.mockResolvedValueOnce(grant).mockResolvedValueOnce(null)
    const response = await h.ask('МойСклад: мои разрешения')
    expect(response.state).toBe('answered')
    if (response.state !== 'answered') return
    expect(response.response.sources).toEqual([])
    expect(response.response.answer).toContain('изменились во время проверки')
    expect(response.response.answer).not.toContain('customerorder')
  })

  it('never mistakes unavailable archive inspection for revoked consent', async () => {
    const h = setup()
    const repo = {
      workspaceId: 'ws_1',
      listConnections: h.listConnections,
      appendAudit: async () => {},
    } as unknown as WorkspaceRepository
    const response = await answerWorkspaceQuestion({
      repo,
      message: 'Какие разрешения из моего склада доступны?',
      at,
      locale: 'ru',
      actorRole: 'owner',
    })
    expect(response.state).toBe('answered')
    if (response.state !== 'answered') return
    expect(response.response.answer).toContain('сейчас недоступна')
    expect(response.response.answer).not.toContain('нет действующего согласия')
  })
})
