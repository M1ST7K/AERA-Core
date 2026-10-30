import {
  fetchBitrix24DealStageHistory,
  fetchBitrix24PipelineCatalog,
  type CrmPipelineCatalog,
} from '@aera/connector-presets'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy, type RestConfig, type RestTransport } from '@aera/connector-rest'
import type { CanonicalRecord, FunnelStageTransition } from '@aera/domain'
import type { SuccessfulSyncHook } from './runtime'

const MAX_STAGE_HISTORY = 100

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

function catalogMeta(catalog: CrmPipelineCatalog, pipelineId: string, stageId: string) {
  const pipeline = catalog.find((item) => item.id === pipelineId)
  const stage = pipeline?.stages.find((item) => item.id === stageId)
  return {
    ...(pipeline?.name ? { pipelineName: pipeline.name } : {}),
    ...(stage?.name ? { stageName: stage.name } : {}),
    ...(stage?.order !== undefined ? { order: stage.order } : {}),
  }
}

function enrichCurrentStage(record: CanonicalRecord, catalog: CrmPipelineCatalog) {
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

export function createFunnelEnrichmentHook(options: {
  restEgress?: EgressPolicy
  restTransport?: RestTransport
} = {}): SuccessfulSyncHook {
  const policy = options.restEgress ?? DEFAULT_EGRESS_POLICY
  return async ({ repo, connection, credentials, kind, job }) => {
    if (connection.config?.['template'] !== 'bitrix24') return
    const config = connection.config as unknown as RestConfig
    const fetchOptions = {
      policy,
      ...(options.restTransport ? { transport: options.restTransport } : {}),
    }

    let catalog = Array.isArray(connection.config?.['pipelineCatalog'])
      ? (connection.config!['pipelineCatalog'] as CrmPipelineCatalog)
      : []
    const refreshCatalog = catalog.length === 0 || kind !== 'incremental'
    if (refreshCatalog) {
      try {
        const fresh = await fetchBitrix24PipelineCatalog(config, credentials, fetchOptions)
        if (fresh.length) catalog = fresh
      } catch {
        // Optional metadata must never turn a successful business sync into a failed sync.
      }
    }

    const historyMarker = connection.config?.['bitrixStageHistoryBackfilledAt']
    const refreshHistory = kind !== 'incremental' || typeof historyMarker !== 'string'
    let providerHistory: Awaited<ReturnType<typeof fetchBitrix24DealStageHistory>> | null = null
    if (refreshHistory) {
      try {
        providerHistory = await fetchBitrix24DealStageHistory(config, credentials, catalog, fetchOptions)
      } catch {
        // Keep bounded observed history when this webhook cannot read native history.
      }
    }

    const records = (await repo.listRecords()).filter(
      (record) => record.connectionId === connection.id && !record.deleted && record.attributes.funnelStage,
    )
    if (catalog.length || providerHistory) {
      for (const original of records) {
        let record = catalog.length ? enrichCurrentStage(original, catalog) : original
        const native = providerHistory?.get(record.source.providerEntityId)
        if (native) {
          const observed = record.attributes.stageHistory ?? []
          record = {
            ...record,
            attributes: {
              ...record.attributes,
              stageHistory: mergeHistory(native, observed),
            },
          }
        }
        if (record !== original) await repo.saveRecord(record)
      }
    }

    if (catalog.length || providerHistory) {
      const latest = (await repo.getConnection(connection.id)) ?? connection
      await repo.saveConnection({
        ...latest,
        config: {
          ...(latest.config ?? {}),
          ...(catalog.length ? { pipelineCatalog: catalog } : {}),
          ...(providerHistory ? { bitrixStageHistoryBackfilledAt: job.finishedAt ?? new Date().toISOString() } : {}),
        },
      })
    }
  }
}
