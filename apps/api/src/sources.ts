import { randomUUID } from 'node:crypto'
import {
  createRestClient,
  createRestConnector,
  diffMappings,
  DraftError,
  fetchRestSample,
  parseFieldMaps,
  parseRestConfig,
  parseRestSecrets,
  parseStatusMaps,
  REST_CONNECTOR_KEY,
  requiredFieldsFor,
  restCapabilities,
  secretsForVault,
  testRestConnection,
  validateMapping,
  validateRestDraft,
  type EgressPolicy,
  type MappingChange,
  type RestConfig,
} from '@aera/connector-rest'
import { isConnectorError } from '@aera/connector-sdk'
import type {
  ActivatedSourceDto,
  ConnectionDetailDto,
  LinkRuleDto,
  MappingImpactDto,
  MappingUpdatedDto,
  RestSampleResultDto,
  RestTestResultDto,
  RestValidationDto,
} from '@aera/contracts'
import {
  EntitlementError,
  isOutcomeBearing,
  type CanonicalRecord,
  type Connection,
  type MappingProfile,
  type WorkspaceRole,
} from '@aera/domain'
import { enqueueSyncJob, type WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import type { Context, Hono } from 'hono'
import { HttpError, jsonObject, type Env } from './http'
import { connectionDto, issueDto, latestJobs, sourceDescription, syncJobDto } from './present'
import { RateLimiter } from './rate-limit'

export type SourceRouteDeps = {
  runtime: IntegrationRuntime
  restEgress: EgressPolicy
  now: () => Date
  access: (
    c: Context<Env>,
    minRole?: WorkspaceRole,
  ) => Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>
  onSyncEnqueued?: (workspaceId: string) => void
}

function draftError(error: unknown): never {
  if (error instanceof DraftError)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', error.errors)
  if (isConnectorError(error))
    throw new HttpError(502, `SOURCE_${error.code}`, `errors.source.${error.code}`)
  throw error
}

function validationDto(
  v: ReturnType<typeof validateMapping> & { capabilities: RestValidationDto['capabilities'] },
): RestValidationDto {
  return {
    valid: v.valid,
    issues: v.issues,
    preview: v.preview,
    statuses: v.statuses as Record<string, string[]>,
    capabilities: v.capabilities,
  }
}

async function restConnection(repo: WorkspaceRepository, connectionId: string) {
  const connection = await repo.getConnection(connectionId)
  if (!connection || connection.health.status === 'disconnected')
    throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
  return connection
}

function storedConfig(connection: Connection): RestConfig {
  const parsed = parseRestConfig(connection.config ?? {})
  if (connection.providerKey !== REST_CONNECTOR_KEY || !parsed.ok)
    throw new HttpError(400, 'NOT_A_REST_SOURCE', 'errors.notRestSource')
  return parsed.value
}

/** Records whose meaning would change under the new mapping version. */
function affectedRecords(
  records: readonly CanonicalRecord[],
  connection: Connection,
  config: RestConfig,
  changes: readonly MappingChange[],
): number {
  const typeOf = new Map(config.resources.map((r) => [r.key, r.entityType]))
  return records.filter(
    (r) =>
      r.connectionId === connection.id &&
      changes.some((change) =>
        change.scope === 'field'
          ? r.source.providerEntityType === change.resourceOrType
          : typeOf.get(r.source.providerEntityType) === change.resourceOrType &&
            r.nativeStatus === change.field,
      ),
  ).length
}

async function validateLinks(
  repo: WorkspaceRepository,
  links: unknown,
  crossReferenceFields: ReadonlySet<string>,
): Promise<LinkRuleDto[]> {
  if (links === undefined || links === null) return []
  if (!Array.isArray(links) || links.length > 10)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { links: 'INVALID' })
  const result: LinkRuleDto[] = []
  for (const [i, raw] of links.entries()) {
    const link = raw as Partial<LinkRuleDto>
    const field = `links.${i}`
    if (
      typeof link.field !== 'string' ||
      typeof link.toConnectionId !== 'string' ||
      typeof link.toProviderEntityType !== 'string'
    )
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { [field]: 'INVALID' })
    if (!crossReferenceFields.has(link.field))
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
        [field]: 'UNKNOWN_REFERENCE_FIELD',
      })
    const target = await repo.getConnection(link.toConnectionId)
    if (!target || target.health.status === 'disconnected')
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
        [field]: 'UNKNOWN_LINK_TARGET',
      })
    const targetResources = parseRestConfig(target.config ?? {})
    const resource = targetResources.ok
      ? targetResources.value.resources.find((r) => r.key === link.toProviderEntityType)
      : undefined
    if (targetResources.ok && (!resource || !isOutcomeBearing(resource.entityType)))
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
        [field]: 'LINK_TARGET_NOT_OUTCOME',
      })
    result.push({
      field: link.field,
      toConnectionId: link.toConnectionId,
      toProviderEntityType: link.toProviderEntityType,
    })
  }
  return result
}

/**
 * REST source wizard and management. Every provider call runs here, server-side; the desktop
 * never talks to a provider and never receives a stored secret back.
 */
export function registerSourceRoutes(app: Hono<Env>, deps: SourceRouteDeps) {
  const { runtime, restEgress: policy, now, access } = deps
  // Probes make outbound requests on the caller's behalf; bound them per user.
  const probeLimiter = new RateLimiter(now, 30, 60_000)
  const probe = async (c: Context<Env>) => {
    const ctx = await access(c, 'admin')
    if (!probeLimiter.allow(c.get('userId')))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    return { ...ctx, body: await jsonObject(c) }
  }

  app.post('/workspaces/:workspaceId/sources/rest/test', async (c) => {
    const { body } = await probe(c)
    const result = await testRestConnection(
      { connection: body['connection'], secrets: body['secrets'], path: body['path'] },
      { policy },
    ).catch(draftError)
    return c.json<RestTestResultDto>(result)
  })

  app.post('/workspaces/:workspaceId/sources/rest/sample', async (c) => {
    const { body } = await probe(c)
    const result = await fetchRestSample(
      { connection: body['connection'], resource: body['resource'], secrets: body['secrets'] },
      { policy },
    ).catch(draftError)
    return c.json<RestSampleResultDto>(result)
  })

  app.post('/workspaces/:workspaceId/sources/rest/validate', async (c) => {
    const { body } = await probe(c)
    const result = await validateRestDraft(
      {
        connection: body['connection'],
        resources: body['resources'],
        secrets: body['secrets'],
        fieldMaps: body['fieldMaps'],
        statusMaps: body['statusMaps'],
      },
      { policy },
    ).catch(draftError)
    return c.json<RestValidationDto>(validationDto(result))
  })

  app.post('/workspaces/:workspaceId/sources/rest', async (c) => {
    const { repo, body } = await probe(c)
    const displayName = typeof body['displayName'] === 'string' ? body['displayName'].trim() : ''
    if (displayName.length < 1 || displayName.length > 80)
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
        displayName: 'REQUIRED',
      })
    const draft = await validateRestDraft(
      {
        connection: body['connection'],
        resources: body['resources'],
        secrets: body['secrets'],
        fieldMaps: body['fieldMaps'],
        statusMaps: body['statusMaps'],
      },
      { policy },
    ).catch(draftError)
    if (!draft.valid)
      throw new HttpError(
        422,
        'MAPPING_INVALID',
        'errors.mappingInvalid',
        Object.fromEntries(
          draft.issues
            .filter((i) => i.severity === 'error')
            .map((i) => [`${i.resource}.${i.field}`, i.code]),
        ),
      )
    const xrefFields = new Set(
      Object.values(draft.fieldMaps).flatMap((m) => (m.crossReferences ?? []).map((x) => x.field)),
    )
    const links = await validateLinks(repo, body['links'], xrefFields)
    const secrets = parseRestSecrets(draft.config.auth, body['secrets'])
    if (!secrets.ok)
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', secrets.errors)
    let connection: Connection
    try {
      connection = await runtime.addConnection(repo, {
        connector: createRestConnector({
          config: draft.config,
          capabilities: draft.capabilities,
          policy,
        }),
        displayName,
        accountDescriptor: new URL(draft.config.baseUrl).host,
        category: 'custom_api',
        credentials: secretsForVault(secrets.value),
        actorId: c.get('userId'),
        config: draft.config as unknown as Record<string, unknown>,
        mapping: {
          statusMaps: draft.statusMaps,
          fieldMaps: draft.fieldMaps,
          requiredFields: requiredFieldsFor(draft.config, draft.fieldMaps),
        },
        linkRules: links.map((l) => ({ ...l, method: 'exact_external_id' as const })),
      })
    } catch (error) {
      if (error instanceof EntitlementError)
        throw new HttpError(409, 'ENTITLEMENT_EXCEEDED', 'errors.entitlementExceeded')
      throw error
    }
    const at = now().toISOString()
    const { job } = await enqueueSyncJob(repo, {
      id: `initial_${randomUUID()}`,
      connectionId: connection.id,
      kind: 'initial',
      at,
    })
    deps.onSyncEnqueued?.(repo.workspaceId)
    return c.json<ActivatedSourceDto>(
      { connection: connectionDto(connection, [], now(), job), jobId: job.id, jobState: job.state },
      201,
    )
  })

  app.get('/workspaces/:workspaceId/connections/:connectionId', async (c) => {
    const { repo } = await access(c)
    const connection = await restConnection(repo, c.req.param('connectionId'))
    const [records, jobs, mapping, versions, rules, issues] = await Promise.all([
      repo.listRecords(),
      repo.listSyncJobs(connection.id),
      repo.getMapping(connection.id),
      repo.listMappingVersions(connection.id),
      repo.listLinkRules(),
      repo.listDataQualityIssues(),
    ])
    const recent = [...jobs].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 10)
    return c.json<ConnectionDetailDto>({
      connection: connectionDto(connection, records, now(), latestJobs(jobs).get(connection.id)),
      source: sourceDescription(connection),
      mapping: mapping
        ? {
            version: mapping.version,
            createdAt: mapping.createdAt,
            createdBy: mapping.createdBy,
            fieldMaps: mapping.fieldMaps ?? {},
            statusMaps: mapping.statusMaps,
          }
        : null,
      mappingHistory: versions.map((v) => ({
        version: v.version,
        createdAt: v.createdAt,
        createdBy: v.createdBy,
      })),
      jobs: recent.map(syncJobDto),
      linkRules: rules
        .filter((r) => r.fromConnectionId === connection.id)
        .map((r) => ({
          field: r.field,
          toConnectionId: r.toConnectionId,
          toProviderEntityType: r.toProviderEntityType,
        })),
      issues: issues.filter((i) => i.connectionId === connection.id).map(issueDto),
    })
  })

  /** Impact of a proposed mapping version, checked against a fresh sample with stored credentials. */
  const impactOf = async (
    repo: WorkspaceRepository,
    connection: Connection,
    body: Record<string, unknown>,
  ) => {
    const config = storedConfig(connection)
    const fieldMaps = parseFieldMaps(body['fieldMaps'] ?? {})
    const statusMaps = parseStatusMaps(body['statusMaps'])
    if (!fieldMaps.ok || !statusMaps.ok)
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
        ...(fieldMaps.ok ? {} : fieldMaps.errors),
        ...(statusMaps.ok ? {} : statusMaps.errors),
      })
    const current = await repo.getMapping(connection.id)
    if (!current) throw new HttpError(409, 'MAPPING_MISSING', 'errors.mappingMissing')
    const credentials = await runtime.vault.get(repo, {
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
    })
    const client = createRestClient({ config, policy })
    const samples: Record<string, unknown[]> = {}
    for (const resource of config.resources) {
      samples[resource.key] = await client
        .fetchPage(resource, credentials, null)
        .then((p) => p.records)
        .catch(draftError)
    }
    const validation = validateMapping(config, fieldMaps.value, statusMaps.value, samples)
    const next = { fieldMaps: fieldMaps.value, statusMaps: statusMaps.value }
    const changes = diffMappings(current, next)
    const affected = affectedRecords(await repo.listRecords(), connection, config, changes)
    return {
      config,
      current,
      next,
      impact: {
        currentVersion: current.version,
        changes,
        affectedRecords: affected,
        changesHistoricalSemantics: changes.length > 0 && affected > 0,
        validation: validationDto({
          ...validation,
          capabilities: restCapabilities(config, fieldMaps.value),
        }),
      } satisfies MappingImpactDto,
    }
  }

  app.post('/workspaces/:workspaceId/connections/:connectionId/mapping/preview', async (c) => {
    const { repo, body } = await probe(c)
    const connection = await restConnection(repo, c.req.param('connectionId'))
    return c.json<MappingImpactDto>((await impactOf(repo, connection, body)).impact)
  })

  app.put('/workspaces/:workspaceId/connections/:connectionId/mapping', async (c) => {
    const { repo, body } = await probe(c)
    const connection = await restConnection(repo, c.req.param('connectionId'))
    const { config, current, next, impact } = await impactOf(repo, connection, body)
    if (body['baseVersion'] !== current.version)
      throw new HttpError(409, 'MAPPING_VERSION_CONFLICT', 'errors.mappingVersionConflict')
    if (!impact.validation.valid)
      throw new HttpError(
        422,
        'MAPPING_INVALID',
        'errors.mappingInvalid',
        Object.fromEntries(
          impact.validation.issues
            .filter((i) => i.severity === 'error')
            .map((i) => [`${i.resource}.${i.field}`, i.code]),
        ),
      )
    if (impact.changes.length === 0)
      return c.json<MappingUpdatedDto>({ version: current.version, reprocessJobId: null })
    if (impact.changesHistoricalSemantics && body['confirmHistoricalChange'] !== true)
      throw new HttpError(
        409,
        'MAPPING_CONFIRMATION_REQUIRED',
        'errors.mappingConfirmationRequired',
      )
    const actorId = c.get('userId')
    const profile: Omit<MappingProfile, 'id' | 'workspaceId' | 'createdAt'> = {
      connectionId: connection.id,
      version: current.version + 1,
      createdBy: actorId,
      statusMaps: next.statusMaps,
      fieldMaps: next.fieldMaps,
      requiredFields: requiredFieldsFor(config, next.fieldMaps),
    }
    await runtime.saveMapping(repo, profile, actorId)
    await repo.saveConnection({
      ...connection,
      capabilities: restCapabilities(config, next.fieldMaps),
    })
    let reprocessJobId: string | null = null
    if (impact.changesHistoricalSemantics) {
      const at = now().toISOString()
      // Bounded reprocessing: a full scan of the history window re-normalizes under the new
      // version (the mapping version is part of each record's provider version).
      const { job } = await enqueueSyncJob(repo, {
        id: `reprocess_${randomUUID()}`,
        connectionId: connection.id,
        kind: 'initial',
        at,
      })
      reprocessJobId = job.id
      await repo.appendAudit({
        id: randomUUID(),
        actorId,
        action: 'reprocess_requested',
        targetType: 'connection',
        targetId: connection.id,
        at,
        details: {
          fromVersion: current.version,
          toVersion: profile.version,
          affectedRecords: impact.affectedRecords,
          changes: impact.changes.length,
          jobId: job.id,
        },
      })
      deps.onSyncEnqueued?.(repo.workspaceId)
    }
    return c.json<MappingUpdatedDto>({ version: profile.version, reprocessJobId })
  })
}
