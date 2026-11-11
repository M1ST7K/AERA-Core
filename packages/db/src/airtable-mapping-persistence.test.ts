import { describe, expect, it } from 'vitest'
import { PgDialect, PgInsertBuilder } from 'drizzle-orm/pg-core'
import type { MappingProfile } from '@aera/domain'
import * as schema from './schema'
import { mappingRow } from './store'

describe('mapping profile persistence compatibility', () => {
  it('passes validated null-prototype REST field maps into Drizzle JSONB insert without changing keys', () => {
    // parseFieldMaps returns an Object.create(null) record on purpose.
    const fieldMaps = Object.create(null) as NonNullable<MappingProfile['fieldMaps']>
    fieldMaps['records'] = {}
    const profile: MappingProfile = {
      id: 'map_airtable_test',
      workspaceId: 'ws_airtable_test',
      connectionId: 'conn_airtable_test',
      version: 1,
      statusMaps: {},
      requiredFields: [],
      fieldMaps,
      createdBy: 'user_airtable_test',
      createdAt: '2026-11-11T07:00:00.000Z',
    }

    const row = mappingRow(profile.workspaceId, profile)
    expect(Object.getPrototypeOf(fieldMaps)).toBeNull()
    expect(Object.getPrototypeOf(row.fieldMaps)).toBe(Object.prototype)
    expect(row.fieldMaps).toEqual({ records: {} })
    expect(row.fieldMaps).not.toBe(fieldMaps)

    // Query compilation reproduces the production crash path: store.ts ->
    // PgInsertBuilder.values -> Drizzle entity.is (no real DB or credentials).
    const insert = new PgInsertBuilder(schema.mappingProfiles, undefined as never, new PgDialect())
    const query = insert.values(row).toSQL()
    expect(query.sql).toContain('insert into "mapping_profiles"')
  })
})
