import { randomUUID } from 'node:crypto'
import type { RawIngestionEnvelope } from '@aera/connector-sdk'
import {
  dataQualityIssueKey,
  assertBusinessSourceSlotAvailable,
  nextBusinessConnectionPosition,
  type AuditEntry,
  type CanonicalRecord,
  type Connection,
  type CrossConnectionLinkRule,
  type DashboardLayout,
  type DataQualityIssue,
  type MappingProfile,
  type SourceAuthorityPolicy,
  type SyncJob,
  type Workspace,
  type WorkspaceMembership,
} from '@aera/domain'
import {
  ActiveSyncJobExistsError,
  assertBundleExtras,
  assertConnectionUpdateAllowed,
  claimedSyncJob,
  ConnectionUpdateError,
  PENDING_SYNC_STATES,
  type DataQualityInput,
  type StoredConnectorCredential,
  type TenantStore,
  type WorkspaceRepository,
} from '@aera/ingestion'
import { and, asc, count, desc, eq, inArray, isNull, lte, max, or, sql } from 'drizzle-orm'
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import type { AeraSchema } from './all-schema'
import * as s from './schema'

export type AeraDatabase = PgDatabase<PgQueryResultHKT, AeraSchema>

/** Postgres returns `YYYY-MM-DD HH:MM:SS+00`; the domain compares ISO-8601 strings. */
const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))
const optional = <K extends string, V>(
  key: K,
  value: V | null | undefined,
): Partial<Record<K, V>> =>
  value === null || value === undefined ? {} : ({ [key]: value } as Record<K, V>)
