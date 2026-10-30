import {
  createRestFunnelProvider,
  type EgressPolicy,
  type RestConfig,
  type RestCrmPipelineCatalog,
  type RestFunnelProviderFactory,
  type RestOAuthContext,
  type RestTransport,
} from '@aera/connector-rest'
import type { OAuthClients } from '@aera/connector-sdk'
import type { CanonicalRecord, FunnelStageTransition } from '@aera/domain'
import type { SuccessfulSyncHook } from './runtime'

const MAX_STAGE_HISTORY = 100
/** Metadata is refreshed during ordinary incremental operation instead of becoming permanent cache. */
export const PIPELINE_CATALOG_REFRESH_MS = 24 * 60 * 60 * 1_000

function sameStage(a: FunnelStageTransition, b: FunnelStageTransition) {
  return a.pipelineId === b.pipelineId && a.stageId === b.stageId
}

function mergeHistory(
  provider: readonly FunnelStageTransition[],
  observed: readonly FunnelStageTransition[],
): FunnelStageTransition[] {
  const ordered = [...provider, ...observed].sort(
    (a, b) => a.observedAt.localeCompare(b.observedAt) || (a.evidence === 'provider' ? -1 : 1),
  )
  const result: FunnelStageTransition[] = []
  for (const item of ordered) {
    const last = result.at(-1)
    if (last && sameStage(last, item)) continue
    result.push(item)
  }
  return result.slice(-MAX_STAGE_HISTORY)
}

function catalogMeta(catalog: RestCrmPipelineCatalog, pipelineId: string, stageId: string) {
  const pipeline = catalog.find((item) => item.id === pipelineId)
  const stage = pipeline?.stages.find((item) => item.id === stageId)
  return {
    ...(pipeline?.name ? { pipelineName: pipeline.name } : {}),
    ...(stage?.name ? { stageName: stage.name } : {}),
    ...(stage?.order !== undefined ? { order: stage.order } : {}),
  }
}

function enrichCurrentStage(
  record: CanonicalRecord,
  catalog: RestCrmPipelineCatalog,
): CanonicalRecord {
  const current = record.attributes.funnelStage
  if (!current) return record
  return {
    ...record,
    attributes: {
      ...record.attributes,
      funnelStage: { ...current, ...catalogMeta(catalog, current.pipelineId, current.stageId) },
    },
  }
}

function catalogRefreshDue(
  connection: Parameters<SuccessfulSyncHook>[0]['connection'],
  kind: Parameters<SuccessfulSyncHook>[0]['kind'],
  at: string,
) {
  const catalog = connection.config?.['pipelineCatalog']
  if (!Array.isArray(catalog) || catalog.length === 0 || kind !== 'incremental') return true
  const marker = connection.config?.['funnelPipelineCatalogFetchedAt']
  if (typeof marker !== 'string') return true
  const fetchedAt = Date.parse(marker)
  const now = Date.parse(at)
  return (
    !Number.isFinite(fetchedAt) ||
    !Number.isFinite(now) ||
    now - fetchedAt >= PIPELINE_CATALOG_REFRESH_MS
  )
}

/**
 * Provider-agnostic funnel metadata/history orchestration for durable REST syncs. Provider
 * detection, method names and response parsing stay inside the connector package.
 */
export function createFunnelEnrichmentHook(options: {
  restEgress?: EgressPolicy
  restTransport?: RestTransport
  oauthClients?: OAuthClients
  /** Test seam; production uses the connector-owned factory. */
  providerFactory?: RestFunnelProviderFactory
} = {}): SuccessfulSyncHook {
  const providerFactory = options.providerFactory ?? createRestFunnelProvider
  return async ({ repo, connection, credentials, credentialStore, kind, job, ensureLease }) => {
    if (!connection.config) return
    const config = connection.config as unknown as RestConfig
    const provider = providerFactory(config, {
      ...(options.restEgress ? { restEgress: options.restEgress } : {}),
      ...(options.restTransport ? { restTransport: options.restTransport } : {}),
      ...(options.oauthClients ? { oauthClients: options.oauthClients } : {}),
    })
    if (!provider) return

    const oauth: RestOAuthContext | undefined =
      config.auth.kind === 'oauth2'
        ? { key: `${repo.workspaceId}:${connection.id}`, store: credentialStore }
        : undefined

    let catalog = Array.isArray(connection.config['pipelineCatalog'])
      ? (connection.config['pipelineCatalog'] as RestCrmPipelineCatalog)
      : []
    let catalogFetchedAt: string | undefined
    if (catalogRefreshDue(connection, kind, job.startedAt)) {
      try {
        const fresh = await provider.fetchCatalog(credentials, oauth)
        if (fresh.length) {
          catalog = fresh
          catalogFetchedAt = job.startedAt
        }
      } catch {
        // Optional provider metadata is fail-soft; raw stage ids and observed history remain valid.
      }
    }

    const historyMarker = connection.config['funnelStageHistoryBackfilledAt']
    const needsHistory = kind !== 'incremental' || typeof historyMarker !== 'string'
    let providerHistory: Map<string, FunnelStageTransition[]> | null = null
    if (needsHistory) {
      try {
        providerHistory = await provider.fetchHistory(credentials, catalog, oauth)
      } catch {
        // The connection may lack permission for history; keep bounded observed history instead.
      }
    }

    // Provider calls above may take time. Fence immediately before mutating canonical rows.
    await ensureLease()
    const records = (await repo.listRecords()).filter(
      (record) =>
        record.connectionId === connection.id && !record.deleted && record.attributes.funnelStage,
    )
    for (const snapshot of records) {
      // Merge enrichment onto the newest row visible at write time rather than restoring a stale snapshot.
      const original = (await repo.getRecordByRef(connection.id, snapshot.source)) ?? snapshot
      let record = catalog.length ? enrichCurrentStage(original, catalog) : original
      const native = providerHistory?.get(record.source.providerEntityId)
      if (native) {
        record = {
          ...record,
          attributes: {
            ...record.attributes,
            stageHistory: mergeHistory(native, record.attributes.stageHistory ?? []),
          },
        }
      }
      if (record !== original) await repo.saveRecord(record)
    }

    if (catalog.length || providerHistory || catalogFetchedAt) {
      await ensureLease()
      const latest = (await repo.getConnection(connection.id)) ?? connection
      await repo.saveConnection({
        ...latest,
        config: {
          ...(latest.config ?? {}),
          ...(catalog.length ? { pipelineCatalog: catalog } : {}),
          ...(catalogFetchedAt ? { funnelPipelineCatalogFetchedAt: catalogFetchedAt } : {}),
          ...(providerHistory ? { funnelStageHistoryBackfilledAt: job.startedAt } : {}),
        },
      })
    }
  }
}
