import { describe, expect, it, vi } from 'vitest'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { ConsentedArchiveCoverage } from '@aera/db'
import { answerWorkspaceQuestion } from './ask-aera'
import { isSourceArchiveCoverageQuestion, renderSourceArchiveCoverage } from './ask-aera-source-coverage'

const sample: ConsentedArchiveCoverage = {
  connectionId: 'conn_a', approvedAt: '2026-11-07T10:00:00Z',
  expiresAt: '2026-11-08T10:00:00Z', complete: false,
  storedRows: 300, positionRows: 30, positionDocuments: 12,
  collections: [
    { key: 'product', storedCount: 100, state: 'page_exhausted_unverified',
      reportedTotal: 100, checkedAt: '2026-11-07T10:00:00Z', complete: false },
    { key: 'customerorder', storedCount: 170, state: 'partial',
      reportedTotal: 350, checkedAt: '2026-11-07T10:00:00Z', complete: false },
  ],
}
const source = {
  id: 'conn_a', providerKey: 'rest-api', displayName: 'MoySklad',
  health: { status: 'healthy' },
  config: {
    template: 'moysklad', baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
    auth: { kind: 'bearer' },
    resources: [{ key: 'orders', entityType: 'order', path: '/entity/customerorder', idPath: 'id' }],
  },
}
const fakeRepo = {
  workspaceId: 'ws_a', listConnections: vi.fn(async () => [source]),
} as unknown as WorkspaceRepository

describe('Ask owner-consented MoySklad archive visibility', () => {
  it('matches explicit coverage questions but not product-ranking or ordinary revenue queries', () => {
    expect(isSourceArchiveCoverageQuestion('Какие разрешения МойСклад ты видишь?')).toBe(true)
    expect(isSourceArchiveCoverageQuestion('Почему ты не видишь все данные МойСклад?')).toBe(true)
    expect(isSourceArchiveCoverageQuestion('Show MoySklad permissions and coverage')).toBe(true)
    expect(isSourceArchiveCoverageQuestion('Какие товары продаются лучше всего?')).toBe(false)
    expect(isSourceArchiveCoverageQuestion('Какая выручка по сделкам?')).toBe(false)
    expect(isSourceArchiveCoverageQuestion('Какие категории товаров продаются лучше всего?')).toBe(false)
  })
  it('never confuses a page-exhausted grant with verified full data', () => {
    const text = renderSourceArchiveCoverage({
      locale: 'ru', permitted: true, connected: true, readerAvailable: true, reports: [sample],
    })
    expect(text).toContain('2 категорий')
    expect(text).toContain('300 зашифрованных записей')
    expect(text).toContain('НЕ сверенные итоги')
    expect(text).toContain('product: 100 [page_exhausted_unverified]')
    expect(text).not.toContain('полностью импортировано')
  })
  it('does not send raw records or consume Ask quota for owner access inventory', async () => {
    const reader = vi.fn(async () => sample)
    const result = await answerWorkspaceQuestion({
      repo: fakeRepo, message: 'Какие разрешения МойСклад ты видишь?',
      locale: 'ru', at: new Date('2026-11-07T11:00:00Z'),
      actorRole: 'owner', readSourceCoverage: reader,
    })
    expect(result.state).toBe('answered')
    if (result.state !== 'answered') return
    expect(result.response.kind).toBe('sources')
    expect(result.response.aiRequests).toBeNull()
    expect(result.response.answer).toContain('300 зашифрованных записей')
    expect(reader).toHaveBeenCalledExactlyOnceWith('conn_a')
  })
  it('never reads archive grants for non-owner even when the request asks about rights', async () => {
    const reader = vi.fn(async () => sample)
    const repo = {
      workspaceId: 'ws_a',
      listConnections: vi.fn(async () => [source]),
    } as unknown as WorkspaceRepository
    const result = await answerWorkspaceQuestion({
      repo, message: 'Что мне доступно в МойСклад?',
      locale: 'ru', at: new Date('2026-11-07T11:00:00Z'),
      actorRole: 'member', readSourceCoverage: reader,
    })
    expect(result.state).toBe('answered')
    if (result.state !== 'answered') return
    expect(result.response.answer).toContain('Для просмотра разрешений архивов источников')
    expect(result.response.sources).toEqual([])
    expect(reader).not.toHaveBeenCalled()
    expect(repo.listConnections).not.toHaveBeenCalled()
  })

  it('does not interpret missing consent as provider permission denial', async () => {
    const reader = vi.fn(async () => null)
    const result = await answerWorkspaceQuestion({
      repo: fakeRepo, message: 'Какие разрешения МойСклад ты видишь?',
      locale: 'ru', at: new Date('2026-11-07T11:00:00Z'),
      actorRole: 'owner', readSourceCoverage: reader,
    })
    expect(result.state).toBe('answered')
    if (result.state !== 'answered') return
    expect(result.response.answer).toContain('не означает, что подключённая система отказала')
    expect(result.response.aiRequests).toBeNull()
  })

  it('distinguishes unavailable external reader from a missing consent grant', () => {
    const text = renderSourceArchiveCoverage({
      locale: 'ru', permitted: true, connected: true,
      readerAvailable: false, reports: [],
    })
    expect(text).toContain('только в авторизованном кабинете AERA')
    expect(text).not.toContain('Действующего согласия')
  })

  it('fails closed to non-owner, no-grant or ambiguous multiple connections', () => {
    const denied = renderSourceArchiveCoverage({
      locale: 'ru', permitted: false, connected: true, readerAvailable: true, reports: [sample],
    })
    expect(denied).not.toContain('300')
    const absent = renderSourceArchiveCoverage({
      locale: 'ru', permitted: true, connected: true, readerAvailable: true, reports: [],
    })
    expect(absent).not.toContain('300')
    const ambiguous = renderSourceArchiveCoverage({
      locale: 'ru', permitted: true, connected: true, readerAvailable: true, reports: [sample, sample],
    })
    expect(ambiguous).not.toContain('300')
  })
})
