import { createHash } from 'node:crypto'
import { createRawEnvelope } from '@aera/connector-sdk'
import type { EntityFieldMap } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { createRestConnector } from './connector'
import { parseRestConfig } from './config'
import { extractRecord } from './extract'

const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

describe('privacy-safe phone hash mapping', () => {
  it('hashes the mapped phone before the raw event and keeps only the hash in canonical xrefs', async () => {
    const parsed = parseRestConfig({
      baseUrl: 'https://example.com',
      auth: { kind: 'bearer' },
      resources: [
        {
          key: 'contacts',
          entityType: 'customer',
          path: '/contacts',
          responseRoot: 'items',
          pagination: { kind: 'none' },
          pageSize: 100,
          idPath: 'ID',
          createdAtPath: 'DATE_CREATE',
          updatedAtPath: 'DATE_MODIFY',
        },
      ],
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const resource = parsed.value.resources[0]!
    const fieldMap: EntityFieldMap = {
      label: { path: 'NAME' },
      crossReferences: [{ field: 'phone_hash', path: 'PHONE[0].VALUE' }],
    }
    const extracted = extractRecord(
      {
        ID: '42',
        NAME: 'Иван',
        DATE_CREATE: '2026-10-01T10:00:00+03:00',
        DATE_MODIFY: '2026-10-02T10:00:00+03:00',
        PHONE: [{ VALUE: '+7 (912) 345-67-89' }],
      },
      resource,
      fieldMap,
    )
    const expected = hash('79123456789')
    expect(extracted.payload['xref.phone_hash']).toBe(expected)
    expect(JSON.stringify(extracted.payload)).not.toContain('912345')
    expect(JSON.stringify(extracted.payload)).not.toContain('+7 (912)')

    const connector = createRestConnector({ config: parsed.value })
    const event = {
      providerEntityType: 'contacts',
      providerEntityId: '42',
      eventType: 'snapshot' as const,
      occurredAt: extracted.createdAt!,
      providerVersion: 'v1',
      payload: extracted.payload,
    }
    const envelope = createRawEnvelope({
      id: 'raw_1',
      workspaceId: 'ws_1',
      connectionId: 'conn_1',
      providerKey: connector.key,
      providerVersion: connector.version,
      connectorVersion: connector.version,
      mappingVersion: 1,
      event,
      receivedAt: '2026-10-30T12:00:00.000Z',
    })
    const [canonical] = await connector.normalize({ envelope, payload: event.payload })
    expect(canonical?.crossReferences).toEqual([{ field: 'phone_hash', value: expected }])
  })
})
