import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresDb, migrateDatabaseUrl } from './index'

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']
const MIGRATION = readFileSync(
  new URL('../migrations/0048_bitrix24_stage_rules.sql', import.meta.url),
  'utf8',
)
const LEADS_DENIED = readFileSync(
  new URL('../migrations/0057_bitrix24_leads_access_denied.sql', import.meta.url),
  'utf8',
)

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}

const resource = (key: string, path: string) => ({
  key,
  entityType: key === 'deals' ? 'opportunity' : key === 'leads' ? 'lead' : 'customer',
  path,
  query: { 'order[ID]': 'ASC' },
  responseRoot: 'result',
  pagination: { kind: 'offset', offsetParam: 'start' },
  pageSize: 50,
  timeoutMs: 15000,
  idPath: 'ID',
})
const bitrixConfig = {
  baseUrl: 'https://acme.bitrix24.ru/rest',
  auth: { kind: 'path_secret' },
  staticHeaders: {},
  template: 'bitrix24',
  resources: [
    resource('deals', '/crm.deal.list.json'),
    resource('leads', '/crm.lead.list.json'),
    resource('contacts', '/crm.contact.list.json'),
  ],
}

describe.skipIf(!DATABASE_URL)('0048 Bitrix24 stage rules (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })

  it('adds the rules to Bitrix24 sources only, idempotently, keeping resource order', async () => {
    const db = pg.db
    const ws = `ws_m48_${randomUUID().slice(0, 8)}`
    await db.execute(
      sql`insert into workspaces (id, name, base_currency, timezone, locale) values (${ws}, 'm', 'RUB', 'UTC', 'ru-RU')`,
    )
    const insert = (id: string, providerKey: string, config: unknown) =>
      db.execute(
        sql`insert into connections (id, workspace_id, kind, position, provider_key, provider_version, display_name, account_descriptor, category, capabilities, config, status)
            values (${`${ws}_${id}`}, ${ws}, 'business', 1, ${providerKey}, '1.0.0', ${id}, 'acme', 'crm', '{}'::jsonb, ${JSON.stringify(config)}::jsonb, 'healthy')`,
      )
    await insert('bitrix', 'rest-api', bitrixConfig)
    await insert('other', 'rest-api', { ...bitrixConfig, template: 'retailcrm' })
    await insert('custom', 'rest-api', { ...bitrixConfig, template: undefined })
    await insert('amo', 'amocrm', {})

    await db.execute(sql.raw(MIGRATION))
    await db.execute(sql.raw(MIGRATION))

    const configs = Object.fromEntries(
      rowsOf<{ id: string; config: typeof bitrixConfig }>(
        await db.execute(sql`select id, config from connections where workspace_id = ${ws}`),
      ).map((row) => [row.id.slice(ws.length + 1), row.config]),
    )
    const bitrix = configs['bitrix']!.resources as Array<Record<string, unknown>>
    expect(bitrix.map((r) => r['key'])).toEqual(['deals', 'leads', 'contacts'])
    expect(bitrix[0]).toEqual({
      ...resource('deals', '/crm.deal.list.json'),
      statusFormat: 'pipeline_prefix',
    })
    expect(bitrix[1]).toEqual({
      ...resource('leads', '/crm.lead.list.json'),
      availability: {
        path: '/crm.settings.mode.get.json',
        valuePath: 'result',
        available: ['1'],
        unavailable: ['2'],
      },
    })
    expect(bitrix[2]).toEqual(resource('contacts', '/crm.contact.list.json'))
    expect(configs['other']).toEqual({ ...bitrixConfig, template: 'retailcrm' })
    expect(configs['custom']).toEqual({ ...bitrixConfig, template: undefined })
    expect(configs['amo']).toEqual({})
  })

  it('0057 lets existing Bitrix24 sources skip leads without read rights, idempotently', async () => {
    const db = pg.db
    const ws = `ws_m57_${randomUUID().slice(0, 8)}`
    await db.execute(
      sql`insert into workspaces (id, name, base_currency, timezone, locale) values (${ws}, 'm', 'RUB', 'UTC', 'ru-RU')`,
    )
    const insert = (id: string, config: unknown) =>
      db.execute(
        sql`insert into connections (id, workspace_id, kind, position, provider_key, provider_version, display_name, account_descriptor, category, capabilities, config, status)
            values (${`${ws}_${id}`}, ${ws}, 'business', 1, 'rest-api', '1.0.0', ${id}, 'acme', 'crm', '{}'::jsonb, ${JSON.stringify(config)}::jsonb, 'healthy')`,
      )
    await insert('bitrix', bitrixConfig)
    await insert('other', { ...bitrixConfig, template: 'retailcrm' })
    await db.execute(sql.raw(MIGRATION))
    await db.execute(sql.raw(LEADS_DENIED))
    await db.execute(sql.raw(LEADS_DENIED))

    const configs = Object.fromEntries(
      rowsOf<{ id: string; config: typeof bitrixConfig }>(
        await db.execute(sql`select id, config from connections where workspace_id = ${ws}`),
      ).map((row) => [row.id.slice(ws.length + 1), row.config]),
    )
    const bitrix = configs['bitrix']!.resources as Array<Record<string, unknown>>
    expect(bitrix.map((r) => r['key'])).toEqual(['deals', 'leads', 'contacts'])
    expect(bitrix[1]!['availability']).toEqual({
      path: '/crm.settings.mode.get.json',
      valuePath: 'result',
      available: ['1'],
      unavailable: ['2'],
      onDenied: 'skip',
    })
    expect(bitrix[2]).toEqual(resource('contacts', '/crm.contact.list.json'))
    expect(configs['other']).toEqual({ ...bitrixConfig, template: 'retailcrm' })
  })
})
