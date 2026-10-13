import type { AuthSessionDto } from '@aera/contracts'
import type { InvestigationMutationResponseDto } from '@aera/contracts/investigations'
import type { StoredInvestigationView } from '@aera/db'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { describe, expect, it, vi } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import type { InvestigationRouteStore } from './investigation-routes'

const NOW = '2026-10-13T09:30:00.000Z'

const replayView: StoredInvestigationView = {
  investigation: {
    id: 'inv_replay',
    workspaceId: DEMO_WORKSPACE_ID,
    title: 'Historical replay',
    summary: null,
    status: 'open',
    ownerUserId: DEMO_USER_ID,
    createdBy: DEMO_USER_ID,
    version: 2,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    resolvedAt: null,
    archivedAt: null,
  },
  participantUserIds: [],
  timeline: [],
  signalAttachments: [],
}

describe('Investigation Signal replay ordering', () => {
  it('returns a durable replay before applying current history retention to new work', async () => {
    const findAppendReplay = vi.fn(async () => replayView)
    const append = vi.fn(async () => {
      throw new Error('append must not run for an exact replay')
    })
    const unavailable = async () => {
      throw new Error('unexpected store call')
    }
    const investigationStore = {
      list: unavailable,
      get: unavailable,
      create: unavailable,
      manage: unavailable,
      append,
      findAppendReplay,
    } as unknown as InvestigationRouteStore

    const ctx = await bootstrapDemoApi({
      now: () => new Date(NOW),
      investigationStore,
    })
    const sessionResponse = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    const session = (await sessionResponse.json()) as AuthSessionDto

    const response = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/investigations/inv_replay/timeline`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${session.accessToken}`,
          'content-type': 'application/json',
          'x-aera-idempotency-key': 'retention-replay',
        },
        body: JSON.stringify({
          type: 'signal',
          baseVersion: 1,
          signalId: 'sig_historical',
          period: {
            from: '2020-01-01T00:00:00+00:00',
            to: '2020-02-01T00:00:00+00:00',
          },
        }),
      },
    )
    const body = (await response.json()) as InvestigationMutationResponseDto

    expect(response.status).toBe(201)
    expect(body.replayed).toBe(true)
    expect(body.investigation.investigation.id).toBe('inv_replay')
    expect(findAppendReplay).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: DEMO_WORKSPACE_ID,
        investigationId: 'inv_replay',
        actorId: DEMO_USER_ID,
        idempotencyKey: 'retention-replay',
        mutation: {
          type: 'signal',
          baseVersion: 1,
          signalId: 'sig_historical',
          period: {
            from: '2020-01-01T00:00:00.000Z',
            to: '2020-02-01T00:00:00.000Z',
          },
        },
      }),
    )
    expect(append).not.toHaveBeenCalled()
  })
})
