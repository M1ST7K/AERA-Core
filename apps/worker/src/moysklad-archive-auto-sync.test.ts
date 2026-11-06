import { ConnectorError } from '@aera/connector-sdk'
import { describe, expect, it, vi } from 'vitest'
import {
  MoyskladArchiveAutoSync,
  type ArchivePageAuthority,
  type PendingArchivePage,
  type ReadArchivePage,
} from './moysklad-archive-auto-sync'

const at = new Date('2026-11-06T10:00:00.000Z')
const pending: PendingArchivePage = {
  workspaceId: 'ws_a', connectionId: 'conn_a',
  collection: 'product', nextOffset: 0,
  approvedAt: '2026-11-06T09:00:00.000Z',
}
const page = {
  ...pending, expectedOffset: pending.nextOffset, nextOffset: null,
  reportedTotal: 1, checkedAt: at.toISOString(),
  consentApprovedAt: pending.approvedAt,
  rows: [{ id: 'p1', value: { id: 'p1', name: 'private sample' } }],
}

function setup(overrides: {
  authorized?: boolean
  workspaceAllowed?: boolean
  commit?: boolean
  pageCount?: number
} = {}) {
  const pendingPageWindow = vi.fn(async () => ({
    pages: overrides.pageCount === 0 ? [] : [pending],
    nextAfter: null,
  }))
  const isAuthorized = vi.fn(async () => overrides.authorized ?? true)
  const commitPage = vi.fn(async () => overrides.commit ?? true)
  const readPage = vi.fn(async () => page)
  const isWorkspaceAllowed = vi.fn(async () => overrides.workspaceAllowed ?? true)
  const store = { pendingPageWindow, isAuthorized, commitPage } as ArchivePageAuthority
  const worker = new MoyskladArchiveAutoSync(store, readPage as ReadArchivePage,
    isWorkspaceAllowed, () => at)
  return { worker, pendingPageWindow, isAuthorized, commitPage, readPage, isWorkspaceAllowed }
}

describe('MoySklad opt-in auto-sync boundary', () => {
  it('fetches a bounded page only for independently consented, non-frozen tenant', async () => {
    const s = setup()
    expect(await s.worker.tick()).toEqual({ committed: 1, rejected: 0, deferred: 0 })
    expect(s.pendingPageWindow).toHaveBeenCalledWith(at.toISOString(), 4, undefined, 0)
    expect(s.isWorkspaceAllowed).toHaveBeenCalledWith('ws_a')
    expect(s.isAuthorized).toHaveBeenCalledWith({
      ...pending, at: at.toISOString(),
    })
    expect(s.readPage).toHaveBeenCalledOnce()
    expect(s.commitPage).toHaveBeenCalledWith({
      ...page, committedAt: at.toISOString(),
    })
    expect(JSON.stringify(await s.worker.tick())).not.toContain('private sample')
  })

  it('never calls vault/provider when scoped consent is missing or billing workspace is frozen', async () => {
    for (const overrides of [{ authorized: false }, { workspaceAllowed: false }]) {
      const s = setup(overrides)
      const outcome = await s.worker.tick()
      expect(outcome.committed).toBe(0)
      expect(s.readPage).not.toHaveBeenCalled()
      expect(s.commitPage).not.toHaveBeenCalled()
    }
  })

  it('treats a stale concurrent cursor as a rejected commit, never a second write', async () => {
    const s = setup({ commit: false })
    expect(await s.worker.tick()).toEqual({ committed: 0, rejected: 1, deferred: 0 })
    expect(s.commitPage).toHaveBeenCalledTimes(1)
  })

  it('backs off on provider 429 without immediately requesting the same credentials twice', async () => {
    const s = setup()
    s.readPage.mockRejectedValueOnce(new ConnectorError('RATE_LIMITED', 'rate', {
      retryAfterSeconds: 120,
    }))
    expect(await s.worker.tick()).toMatchObject({ committed: 0, deferred: 1 })
    expect(await s.worker.tick()).toMatchObject({ committed: 0, deferred: 1 })
    expect(s.readPage).toHaveBeenCalledTimes(1)
  })

  it('does not overlap archive scans and returns safely after a transient failure', async () => {
    let resolve!: (value: typeof page) => void
    const s = setup()
    s.readPage.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    const running = s.worker.tick()
    expect(await s.worker.tick()).toEqual({ committed: 0, rejected: 0, deferred: 0 })
    resolve(page)
    expect((await running).committed).toBe(1)
    expect(s.readPage).toHaveBeenCalledTimes(1)
  })

  it('does nothing when no collection has been consented', async () => {
    const s = setup({ pageCount: 0 })
    expect(await s.worker.tick()).toEqual({ committed: 0, rejected: 0, deferred: 0 })
    expect(s.isAuthorized).not.toHaveBeenCalled()
    expect(s.readPage).not.toHaveBeenCalled()
  })
})
