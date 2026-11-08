import { createRawEnvelope } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import { parseRestConfig } from './config'
import { createRestConnector, restCapabilities } from './connector'
import { validateMapping } from './mapping'

describe('external-source tasks are read-only and never deals', () => {
  const parse = () =>
    parseRestConfig({
      baseUrl: 'https://api.airtable.com/v0',
      auth: { kind: 'bearer' },
      resources: [
        {
          key: 'records',
          entityType: 'external_task',
          path: '/app12345678901234/tbl12345678901234',
          idPath: 'id',
          createdAtPath: 'createdTime',
        },
      ],
    })

  it('advertises the distinct external task read capability, not CRM sales or write-back', () => {
    const parsed = parse()
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const caps = restCapabilities(parsed.value)
    expect(caps.externalTasks).toBe(true)
    expect(caps.opportunities).toBe(false)
    expect(caps.orders).toBe(false)
    expect(caps.writeBack.createTask).toBe(false)
  })

  it('permits a source-native status field but never demands funnel-stage mapping', () => {
    const parsed = parse()
    if (!parsed.ok) throw new Error('External task config rejected')
    const result = validateMapping(
      parsed.value,
      {
        records: {
          label: { path: 'fields.fld12345678901234' },
          status: { path: 'fields.fld98765432109876' },
        },
      },
      {},
      { records: [] },
    )
    expect(result.issues.filter((issue) => issue.severity === 'error')).toEqual([])
  })

  it('preserves title and native status without inventing a paid sale or managed task', async () => {
    const parsed = parse()
    if (!parsed.ok) throw new Error('External task config rejected')
    const connector = createRestConnector({ config: parsed.value })
    const occurredAt = '2026-11-08T10:00:00.000Z'
    const payload = { label: 'Позвонить клиенту', status: 'В работе' }
    const envelope = createRawEnvelope({
      id: 'raw_task_1',
      workspaceId: 'ws_a',
      connectionId: 'conn_tasks',
      providerKey: 'rest-api',
      providerVersion: '1',
      connectorVersion: '1.0.0',
      mappingVersion: 1,
      receivedAt: occurredAt,
      event: {
        providerEntityType: 'records',
        providerEntityId: 'rec123456',
        eventType: 'snapshot',
        occurredAt,
        payload,
      },
    })
    const [normalized] = await connector.normalize({ envelope, payload })
    expect(normalized?.canonicalType).toBe('external_task')
    expect(normalized?.attributes).toMatchObject({ displayLabel: 'Позвонить клиенту' })
    expect(normalized?.nativeStatus).toBe('В работе')
    expect(normalized?.attributes).not.toHaveProperty('expectedValue')
    expect(normalized?.attributes).not.toHaveProperty('amount')
  })
})
