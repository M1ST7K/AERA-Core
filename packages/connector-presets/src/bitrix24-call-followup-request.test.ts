import {
  createRestConnector,
  restCapabilities,
  type JsonResponse,
  type SafeRequest,
} from '@aera/connector-rest'
import type { ConnectorContext } from '@aera/connector-sdk'
import type { MappingProfile } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { compilePreset } from './compile'
import { presetById } from './index'

const NOW = new Date('2026-10-30T12:00:00.000Z')
const response = (body: unknown): JsonResponse => ({
  status: 200,
  headers: {},
  body,
  bytes: 0,
  durationMs: 1,
})

describe('Bitrix24 call-followup request fields', () => {
  it('explicitly requests PHONE together with every field needed by lead/contact mapping', async () => {
    const compiled = compilePreset(presetById('bitrix24')!, {
      portal: 'acme.bitrix24.ru',
      webhook: '1/secret',
    })
    const requested: URL[] = []
    const transport = async (request: SafeRequest): Promise<JsonResponse> => {
      requested.push(new URL(request.url))
      if (request.url.pathname.endsWith('/crm.settings.mode.get.json'))
        return response({ result: 1 })
      return response({ result: [] })
    }
    const connector = createRestConnector({
      config: compiled.config,
      capabilities: restCapabilities(compiled.config, compiled.fieldMaps),
      transport,
    })
    const mapping: MappingProfile = {
      id: 'mapping',
      workspaceId: 'ws',
      connectionId: 'conn',
      version: 1,
      createdAt: NOW.toISOString(),
      createdBy: 'test',
      statusMaps: compiled.statusMaps,
      fieldMaps: compiled.fieldMaps,
      requiredFields: [],
    }
    const ctx = {
      workspaceId: 'ws',
      connectionId: 'conn',
      credentials: compiled.secrets as Record<string, string>,
      config: compiled.config as unknown as Record<string, unknown>,
      mapping,
      historyFrom: '2026-09-01T00:00:00.000Z',
      now: () => NOW,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    } as unknown as ConnectorContext

    await connector.runIncrementalSync(ctx, null)

    const selected = (suffix: string) => {
      const url = requested.find((item) => item.pathname.endsWith(suffix))
      expect(url, `request ${suffix}`).toBeDefined()
      return [...url!.searchParams.entries()]
        .filter(([key]) => /^select\[\d+\]$/.test(key))
        .map(([, value]) => value)
    }

    expect(selected('/crm.lead.list.json')).toEqual(
      expect.arrayContaining([
        'ID',
        'DATE_CREATE',
        'DATE_MODIFY',
        'STATUS_ID',
        'CONTACT_ID',
        'PHONE',
      ]),
    )
    expect(selected('/crm.contact.list.json')).toEqual(
      expect.arrayContaining(['ID', 'DATE_CREATE', 'DATE_MODIFY', 'NAME', 'PHONE']),
    )
  })
})
