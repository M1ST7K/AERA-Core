import { MVP_ENTITLEMENTS, PlatformRuleError } from '@aera/domain'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, DrizzleTenantStore } from './index'

const AT = '2026-10-23T12:00:00.000Z'
let database: Awaited<ReturnType<typeof createPgliteDb>>
let memory: MemoryTenantStore
let sqlStore: DrizzleTenantStore

beforeAll(async () => {
  database = await createPgliteDb()
  memory = new MemoryTenantStore()
  sqlStore = new DrizzleTenantStore(database.db)
  for (const store of [memory, sqlStore]) {
    for (const id of ['ws_a', 'ws_b']) {
      await store.createWorkspace({
        id,
        name: id,
        baseCurrency: 'RUB',
        timezone: 'UTC',
        locale: 'ru',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
      })
    }
  }
}, 60_000)

afterAll(async () => {
  await database?.close()
})

describe.each(['memory', 'sql'] as const)('platform store parity: %s', (kind) => {
  const store = (): TenantStore => (kind === 'memory' ? memory : sqlStore)

  it('stores typed property values, pages records, and hides other workspaces', async () => {
    const repo = await store().forWorkspace('ws_a')
    const definition = await repo.createCustomDefinition({
      id: `cod_${kind}`,
      apiName: 'shipment',
      label: 'Shipment',
      at: AT,
      actorId: 'owner',
    })
    const name = await repo.addCustomProperty({
      id: `cop_${kind}_name`,
      definitionId: definition.id,
      key: 'name',
      label: 'Name',
      valueType: 'string',
      required: true,
      at: AT,
      actorId: 'owner',
    })
    await repo.addCustomProperty({
      id: `cop_${kind}_count`,
      definitionId: definition.id,
      key: 'count',
      label: 'Count',
      valueType: 'number',
      required: false,
      at: AT,
      actorId: 'owner',
    })
    const first = await repo.createCustomRecord({
      id: `cor_${kind}_a`,
      definitionId: definition.id,
      values: { name: 'Alpha', count: 0 },
      at: AT,
      actorId: 'owner',
    })
    const second = await repo.createCustomRecord({
      id: `cor_${kind}_b`,
      definitionId: definition.id,
      values: { name: 'Beta' },
      at: AT,
      actorId: 'owner',
    })
    expect(first.values).toEqual({ name: 'Alpha', count: 0 })
    expect(second.values['count']).toBeNull()
    expect(name.required).toBe(true)
    const page = await repo.listCustomRecords({
      definitionId: definition.id,
      limit: 1,
      cursor: null,
      filterProperty: null,
      filterEquals: null,
    })
    expect(page.records).toHaveLength(1)
    expect(page.nextCursor).toBe(page.records[0]?.id)
    const filtered = await repo.listCustomRecords({
      definitionId: definition.id,
      limit: 10,
      cursor: null,
      filterProperty: 'name',
      filterEquals: 'Beta',
    })
    expect(filtered.records.map((record) => record.id)).toEqual([`cor_${kind}_b`])
    const other = await store().forWorkspace('ws_b')
    expect(await other.listCustomDefinitions()).toEqual([])
    await expect(
      repo.createCustomRecord({
        id: `cor_${kind}_bad`,
        definitionId: definition.id,
        values: { name: 'Nope', unknown: true },
        at: AT,
        actorId: 'owner',
      }),
    ).rejects.toBeInstanceOf(PlatformRuleError)
  })

  it('rejects unsupported execution and rolls back a field batch if a later target is invalid', async () => {
    const repo = await store().forWorkspace('ws_a')
    const definition = await repo.createCustomDefinition({
      id: `botdef_${kind}`,
      apiName: 'bottarget',
      label: 'Target',
      at: AT,
      actorId: 'owner',
    })
    await repo.addCustomProperty({
      id: `botprop_${kind}`,
      definitionId: definition.id,
      key: 'value',
      label: 'Value',
      valueType: 'string',
      required: false,
      at: AT,
      actorId: 'owner',
    })
    const record = await repo.createCustomRecord({
      id: `botrec_${kind}`,
      definitionId: definition.id,
      values: { value: 'before' },
      at: AT,
      actorId: 'owner',
    })
    const write = {
      kind: 'field_write' as const,
      recordId: record.id,
      propertyKey: 'value',
      value: 'after',
    }
    const blocked = await repo.saveBot({
      id: `blocked_${kind}`,
      name: 'Unsupported branch',
      steps: [write, { kind: 'wait', seconds: 10 }],
      at: AT,
      actorId: 'owner',
    })
    const before = await repo.listAudit()
    await expect(
      repo.recordAutomationExecution({
        id: `run_blocked_${kind}`,
        botId: blocked.id,
        at: AT,
        actorId: 'owner',
      }),
    ).rejects.toMatchObject({ code: 'BOT_RUNTIME_UNAVAILABLE' })
    expect(await repo.listAutomationOutbox(blocked.id)).toEqual([])
    expect(await repo.listAudit()).toEqual(before)
    const invalid = await repo.saveBot({
      id: `invalid_${kind}`,
      name: 'Invalid later target',
      steps: [write, { ...write, recordId: 'missing' }],
      at: AT,
      actorId: 'owner',
    })
    const beforeFailure = await repo.listAudit()
    await expect(
      repo.recordAutomationExecution({
        id: `run_invalid_${kind}`,
        botId: invalid.id,
        at: AT,
        actorId: 'owner',
      }),
    ).rejects.toMatchObject({ code: 'RECORD_NOT_FOUND' })
    expect(await repo.listAutomationOutbox(invalid.id)).toEqual([])
    expect(await repo.listAudit()).toEqual(beforeFailure)
    const query = {
      definitionId: definition.id,
      limit: 10,
      cursor: null,
      filterProperty: null,
      filterEquals: null,
    }
    const rows = await repo.listCustomRecords(query)
    expect(rows.records[0]?.values['value']).toBe('before')
    const supported = await repo.saveBot({
      id: `supported_${kind}`,
      name: 'Local update',
      steps: [write],
      at: AT,
      actorId: 'owner',
    })
    await repo.recordAutomationExecution({
      id: `run_supported_${kind}`,
      botId: supported.id,
      at: AT,
      actorId: 'owner',
    })
    expect((await repo.listCustomRecords(query)).records[0]?.values['value']).toBe('after')
    expect(await repo.listAutomationOutbox(supported.id)).toHaveLength(1)
  })

  it('revokes an extension only after confirmation and publishes only the published slug', async () => {
    const repo = await store().forWorkspace('ws_a')
    const extension = await repo.installExtension({
      id: `ext_${kind}`,
      key: 'record.activity',
      config: { label: 'Activity' },
      at: AT,
      actorId: 'owner',
    })
    await expect(
      repo.revokeExtension({ id: extension.id, confirm: false, at: AT, actorId: 'owner' }),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' })
    expect((await repo.listExtensions()).find((item) => item.id === extension.id)?.status).toBe(
      'installed',
    )
    expect(
      (await repo.revokeExtension({ id: extension.id, confirm: true, at: AT, actorId: 'owner' }))
        .status,
    ).toBe('revoked')
    const draft = await repo.saveContent({
      id: `cnt_${kind}`,
      kind: 'page',
      slug: `note-${kind}`,
      title: 'Note',
      body: 'Hidden',
      seoTitle: null,
      seoDescription: null,
      at: AT,
      actorId: 'owner',
    })
    expect(await store().findPublishedContent(draft.slug)).toBeNull()
    await repo.publishContent({ id: draft.id, at: AT, actorId: 'owner' })
    expect((await store().findPublishedContent(draft.slug))?.body).toBe('Hidden')
    const other = await store().forWorkspace('ws_b')
    await other.saveContent({
      id: `cnt_${kind}_draft`,
      kind: 'page',
      slug: `secret-${kind}`,
      title: 'Secret',
      body: 'Draft',
      seoTitle: 'Secret',
      seoDescription: null,
      at: AT,
      actorId: 'owner',
    })
    expect(await store().findPublishedContent(`secret-${kind}`)).toBeNull()
    const audits = await repo.listAudit()
    expect(
      audits.some(
        (entry) => entry.action === 'platform_extension_changed' && entry.workspaceId === 'ws_a',
      ),
    ).toBe(true)
    expect(audits.every((entry) => entry.workspaceId === 'ws_a')).toBe(true)
  })
})
