import { MissingFieldError, type ConnectorDefinition } from '@aera/connector-sdk'
import type { Connection } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { ingestEvents } from './pipeline'
import type { WorkspaceRepository } from './repository'

describe('a record missing a required field', () => {
  it('stays as a failed raw record and opens a data-quality issue naming the field', async () => {
    const issues: Array<Record<string, unknown>> = []
    const saved: Array<{ processingStatus: string }> = []
    const repo = {
      workspaceId: 'ws',
      getMapping: async () => undefined,
      hasRawEnvelope: async () => false,
      saveRawEnvelope: async (raw: { processingStatus: string }) => {
        saved.push(raw)
      },
      upsertDataQualityIssue: async (issue: Record<string, unknown>) => {
        issues.push(issue)
      },
    } as unknown as WorkspaceRepository
    const connector = {
      key: 'generic-webhook',
      version: '1',
      normalize: async () => {
        throw new MissingFieldError('payment', 'currency', 'no currency')
      },
    } as unknown as ConnectorDefinition
    const stats = await ingestEvents(
      {
        repo,
        connection: { id: 'conn', providerVersion: '1' } as Connection,
        connector,
        now: () => new Date('2026-11-20T12:00:00Z'),
        newId: () => 'raw-1',
      },
      [
        {
          providerEventId: 'e-1',
          providerEntityType: 'payment',
          providerEntityId: 'P-1',
          eventType: 'created',
          occurredAt: '2026-11-20T11:00:00Z',
          payload: { amount_minor: 10_000 },
        },
      ],
    )
    expect(stats).toMatchObject({ failed: 1, normalized: 0 })
    expect(saved.map((raw) => raw.processingStatus)).toEqual(['failed'])
    expect(issues).toEqual([
      expect.objectContaining({
        section: 'invalid_currency',
        code: 'NORMALIZATION_FAILED',
        connectionId: 'conn',
        messageKey: 'dq.mappedFieldMissing',
        messageParams: { entityType: 'payment', field: 'currency' },
        recommendedActionKey: 'dq.action.reviewMapping',
        affectedMetrics: expect.arrayContaining(['verified_paid_revenue']),
      }),
    ])
  })
})
