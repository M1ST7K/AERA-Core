import { createHash } from 'node:crypto'
import type { AmoTransport } from '@aera/connector-amocrm'
import type { EgressPolicy, RestTransport } from '@aera/connector-rest'
import type { OAuthClients } from '@aera/connector-sdk'
import {
  NativeRecordFailure,
  type Connection,
  type NativeCommand,
  type NativeCommandContext,
  type NativeRecordsResult,
} from '@aera/domain'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import type { Hono } from 'hono'
import { amoClientOf, bitrixCaller, crmProviderKey, type GatewayDeps } from './crm-action-gateways'
import { crmPipelinesOf, type CrmPipelineDto } from './crm-actions'
import { HttpError, jsonObject, type Env } from './http'
import type { SourceRouteDeps } from './sources'

/**
 * «Перенести из amoCRM / Битрикс24»: copies a connected CRM's pipelines, companies, contacts and
 * deals into AERA's own CRM, so a team can move over without retyping. Reads the provider with the
 * stored connection, writes through native record commands with stable ids and idempotency keys:
 * running it again adds only what is new and never duplicates. Nothing is written to the source.
 */

export type ImportedCompany = {
  externalId: string
  name: string
  phone: string | null
  email: string | null
}
export type ImportedContact = ImportedCompany & { companyExternalId: string | null }
export type ImportedDeal = {
  externalId: string
  name: string
  amountMinor: number | null
  currency: string | null
  pipelineId: string | null
  stageId: string | null
  contactExternalId: string | null
  companyExternalId: string | null
}

export type CrmImportReader = {
  companies(): Promise<ImportedCompany[]>
  contacts(): Promise<ImportedContact[]>
  deals(): Promise<ImportedDeal[]>
}

export type CrmImportCounts = {
  pipelines: number
  companies: number
  contacts: number
  deals: number
  skipped: number
}

export type CrmImportJob = {
  connectionId: string
  provider: 'amocrm' | 'bitrix24'
  status: 'running' | 'done' | 'failed'
  step: 'pipelines' | 'companies' | 'contacts' | 'deals' | null
  counts: CrmImportCounts
  error: string | null
  startedAt: string
  finishedAt: string | null
}

type NativeRecords = {
  run(
    workspaceId: string,
    command: NativeCommand,
    ctx: NativeCommandContext,
  ): Promise<NativeRecordsResult>
}

/** At most this many rows per object in one run; a second run continues with the rest. */
export const CRM_IMPORT_MAX_ROWS = 5000
const AMO_PAGE = 250
const BITRIX_PAGE = 50

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
const id = (value: unknown): string | null => {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value : ''
  return /^\d{1,20}$/.test(text) ? text : null
}
const text = (value: unknown, max: number): string | null => {
  const out = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
  return out ? out.slice(0, max) : null
}
const PHONE = /^\+?[\d\s()-]{5,25}$/
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/
const phoneOf = (value: unknown) => {
  const raw = text(value, 30)
  return raw && PHONE.test(raw) ? raw : null
}
const emailOf = (value: unknown) => {
  const raw = text(value, 254)?.toLowerCase() ?? null
  return raw && EMAIL.test(raw) ? raw : null
}
const money = (value: unknown): number | null => {
  const amount = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(amount) && amount >= 0 && amount < 1e13 ? Math.round(amount * 100) : null
}
const currencyOf = (value: unknown) =>
  typeof value === 'string' && /^[A-Z]{3}$/.test(value) ? value : null

// --- amoCRM ---------------------------------------------------------------------------------

/** amoCRM keeps phones and emails as multi-value custom fields with field_code PHONE / EMAIL. */
function amoField(entity: Record<string, unknown>, code: 'PHONE' | 'EMAIL'): unknown {
  const fields = entity['custom_fields_values']
  if (!Array.isArray(fields)) return null
  for (const raw of fields) {
    const field = record(raw)
    if (field?.['field_code'] !== code || !Array.isArray(field['values'])) continue
    return record(field['values'][0])?.['value'] ?? null
  }
  return null
}

const firstEmbeddedId = (entity: Record<string, unknown>, key: string, main = false) => {
  const list = record(entity['_embedded'])?.[key]
  if (!Array.isArray(list)) return null
  const pick = main ? (list.find((item) => record(item)?.['is_main'] === true) ?? list[0]) : list[0]
  return id(record(pick)?.['id'])
}

export function amoImportReader(
  get: (path: string, query: Record<string, string>) => Promise<{ body: unknown }>,
  currency: string,
): CrmImportReader {
  const pages = async (path: string, key: string, extra: Record<string, string> = {}) => {
    const out: Record<string, unknown>[] = []
    for (let page = 1; out.length < CRM_IMPORT_MAX_ROWS; page += 1) {
      const query = { ...extra, limit: String(AMO_PAGE), page: String(page) }
      const body = record((await get(path, query)).body)
      const list = record(body?.['_embedded'])?.[key]
      if (!Array.isArray(list) || list.length === 0) break
      for (const item of list) {
        const row = record(item)
        if (row) out.push(row)
      }
      if (list.length < AMO_PAGE) break
    }
    return out.slice(0, CRM_IMPORT_MAX_ROWS)
  }
  return {
    async companies() {
      return (await pages('companies', 'companies')).flatMap((row) => {
        const externalId = id(row['id'])
        const name = text(row['name'], 200)
        return externalId && name
          ? [
              {
                externalId,
                name,
                phone: phoneOf(amoField(row, 'PHONE')),
                email: emailOf(amoField(row, 'EMAIL')),
              },
            ]
          : []
      })
    },
    async contacts() {
      return (await pages('contacts', 'contacts', { with: 'companies' })).flatMap((row) => {
        const externalId = id(row['id'])
        const name =
          text(row['name'], 200) ??
          text([row['first_name'], row['last_name']].filter(Boolean).join(' '), 200)
        return externalId && name
          ? [
              {
                externalId,
                name,
                phone: phoneOf(amoField(row, 'PHONE')),
                email: emailOf(amoField(row, 'EMAIL')),
                companyExternalId: firstEmbeddedId(row, 'companies'),
              },
            ]
          : []
      })
    },
    async deals() {
      return (await pages('leads', 'leads', { with: 'contacts' })).flatMap((row) => {
        const externalId = id(row['id'])
        if (!externalId) return []
        return [
          {
            externalId,
            name: text(row['name'], 200) ?? `Сделка №${externalId}`,
            amountMinor: money(row['price']),
            currency,
            pipelineId: id(row['pipeline_id']),
            stageId: id(row['status_id']),
            contactExternalId: firstEmbeddedId(row, 'contacts', true),
            companyExternalId: firstEmbeddedId(row, 'companies'),
          },
        ]
      })
    },
  }
}

// --- Bitrix24 -------------------------------------------------------------------------------

export const BITRIX_IMPORT_PATHS = new Set([
  '/crm.company.list.json',
  '/crm.contact.list.json',
  '/crm.deal.list.json',
])

const bitrixMulti = (value: unknown) => (Array.isArray(value) ? record(value[0])?.['VALUE'] : null)

export function bitrixImportReader(
  call: (path: string, query: Record<string, string>) => Promise<{ body: unknown }>,
): CrmImportReader {
  const pages = async (path: string, select: string[]) => {
    const out: Record<string, unknown>[] = []
    let start = 0
    while (out.length < CRM_IMPORT_MAX_ROWS) {
      // Plain GET query keys (select[0]=ID…) keep the request a simple read.
      const query: Record<string, string> = { 'order[ID]': 'ASC', start: String(start) }
      select.forEach((field, index) => (query[`select[${index}]`] = field))
      const body = record((await call(path, query)).body)
      const list = body?.['result']
      if (!Array.isArray(list) || list.length === 0) break
      for (const item of list) {
        const row = record(item)
        if (row) out.push(row)
      }
      const next = typeof body?.['next'] === 'number' ? body['next'] : null
      if (next === null || list.length < BITRIX_PAGE) break
      start = next
    }
    return out.slice(0, CRM_IMPORT_MAX_ROWS)
  }
  return {
    async companies() {
      return (await pages('/crm.company.list.json', ['ID', 'TITLE', 'PHONE', 'EMAIL'])).flatMap(
        (row) => {
          const externalId = id(row['ID'])
          const name = text(row['TITLE'], 200)
          return externalId && name
            ? [
                {
                  externalId,
                  name,
                  phone: phoneOf(bitrixMulti(row['PHONE'])),
                  email: emailOf(bitrixMulti(row['EMAIL'])),
                },
              ]
            : []
        },
      )
    },
    async contacts() {
      return (
        await pages('/crm.contact.list.json', [
          'ID',
          'NAME',
          'LAST_NAME',
          'PHONE',
          'EMAIL',
          'COMPANY_ID',
        ])
      ).flatMap((row) => {
        const externalId = id(row['ID'])
        const name = text([row['NAME'], row['LAST_NAME']].filter(Boolean).join(' '), 200)
        return externalId && name
          ? [
              {
                externalId,
                name,
                phone: phoneOf(bitrixMulti(row['PHONE'])),
                email: emailOf(bitrixMulti(row['EMAIL'])),
                companyExternalId: id(row['COMPANY_ID']) === '0' ? null : id(row['COMPANY_ID']),
              },
            ]
          : []
      })
    },
    async deals() {
      return (
        await pages('/crm.deal.list.json', [
          'ID',
          'TITLE',
          'OPPORTUNITY',
          'CURRENCY_ID',
          'CATEGORY_ID',
          'STAGE_ID',
          'CONTACT_ID',
          'COMPANY_ID',
        ])
      ).flatMap((row) => {
        const externalId = id(row['ID'])
        if (!externalId) return []
        const category = id(row['CATEGORY_ID'])
        const stage = typeof row['STAGE_ID'] === 'string' ? row['STAGE_ID'] : ''
        const nonZero = (value: unknown) => {
          const out = id(value)
          return out && out !== '0' ? out : null
        }
        return [
          {
            externalId,
            name: text(row['TITLE'], 200) ?? `Сделка №${externalId}`,
            amountMinor: money(row['OPPORTUNITY']),
            currency: currencyOf(row['CURRENCY_ID']),
            // The stored catalog names the default pipeline «default» and strips the C<n>: prefix.
            pipelineId: !category || category === '0' ? 'default' : category,
            stageId: stage.replace(/^C\d+:/, '') || null,
            contactExternalId: nonZero(row['CONTACT_ID']),
            companyExternalId: nonZero(row['COMPANY_ID']),
          },
        ]
      })
    },
  }
}

// --- Writing into AERA's CRM ----------------------------------------------------------------

const idOf = (result: NativeRecordsResult): string | null => {
  if (result.kind !== 'entity' && result.kind !== 'replay') return null
  const value = record(result.body)?.['id']
  return typeof value === 'string' ? value : null
}

const stagesOf = (result: NativeRecordsResult): string[] => {
  if (result.kind !== 'entity' && result.kind !== 'replay') return []
  const stages = record(result.body)?.['stages']
  return Array.isArray(stages)
    ? stages.flatMap((stage) => {
        const value = record(stage)?.['id']
        return typeof value === 'string' ? [value] : []
      })
    : []
}

const kindOf = (state: string | null): 'won' | 'lost' | undefined => {
  const value = (state ?? '').toLowerCase()
  if (['won', 'success', 'successful', 'closed_won'].includes(value)) return 'won'
  if (['lost', 'failure', 'failed', 'closed_lost'].includes(value)) return 'lost'
  return undefined
}

/**
 * Writes the rows. Every command carries a stable id and idempotency key derived from the
 * connection and the source id, so a repeated run replays instead of duplicating.
 */
export async function runCrmImport(input: {
  records: NativeRecords
  workspaceId: string
  actorId: string
  connection: Connection
  providerLabel: string
  pipelines: readonly CrmPipelineDto[]
  reader: CrmImportReader
  now: () => Date
  onProgress?: (step: CrmImportJob['step'], counts: CrmImportCounts) => void
}): Promise<CrmImportCounts> {
  const { records, workspaceId, actorId, connection } = input
  const counts: CrmImportCounts = { pipelines: 0, companies: 0, contacts: 0, deals: 0, skipped: 0 }
  const context = (key: string, command: NativeCommand): NativeCommandContext => ({
    now: input.now().toISOString(),
    actorId,
    origin: 'user',
    confirmed: true,
    correlationId: null,
    idempotencyKey: `crm-import-${createHash('sha256').update([workspaceId, connection.id, key].join('\0')).digest('hex').slice(0, 40)}`,
    route: `crm-import:${connection.id}`,
    bodyHash: createHash('sha256').update(JSON.stringify(command)).digest('hex'),
    activeMemberIds: [],
    // A pipeline allocates one id per stage: number them so each stays distinct and stable.
    allocateId: (() => {
      let n = 0
      return (prefix: string) =>
        `${prefix}_${createHash('sha256')
          .update([workspaceId, connection.id, key, prefix, String((n += 1))].join('\0'))
          .digest('hex')
          .slice(0, 24)}`
    })(),
  })
  const create = async (key: string, object: string, body: Record<string, unknown>) => {
    const command = { type: 'create', object, body } as unknown as NativeCommand
    try {
      return await records.run(workspaceId, command, context(key, command))
    } catch (error) {
      // One refused row (a bad phone, a field rule) must not stop the whole move.
      if (error instanceof NativeRecordFailure) return null
      throw error
    }
  }

  // Pipelines: one AERA pipeline per source pipeline, stages in the same order.
  input.onProgress?.('pipelines', counts)
  const stageMap = new Map<string, { pipelineId: string; stageId: string }>()
  for (const pipeline of input.pipelines.slice(0, 20)) {
    if (!pipeline.stages.length) continue
    const result = await create(`pipeline:${pipeline.id}`, 'pipeline', {
      name: `${pipeline.name} (${input.providerLabel})`.slice(0, 80),
      stages: pipeline.stages.slice(0, 30).map((stage) => ({
        name: stage.name.slice(0, 80),
        ...(kindOf(stage.state) ? { kind: kindOf(stage.state) } : {}),
      })),
    })
    const pipelineId = result ? idOf(result) : null
    if (!pipelineId || !result) {
      counts.skipped += 1
      continue
    }
    counts.pipelines += 1
    const stageIds = stagesOf(result)
    pipeline.stages.slice(0, 30).forEach((stage, index) => {
      const stageId = stageIds[index]
      if (stageId) stageMap.set(`${pipeline.id}\0${stage.id}`, { pipelineId, stageId })
    })
  }

  input.onProgress?.('companies', counts)
  const companies = new Map<string, string>()
  for (const company of await input.reader.companies()) {
    const result = await create(`company:${company.externalId}`, 'company', {
      name: company.name,
    })
    const nativeId = result ? idOf(result) : null
    if (nativeId) {
      companies.set(company.externalId, nativeId)
      counts.companies += 1
    } else counts.skipped += 1
    if (counts.companies % 50 === 0) input.onProgress?.('companies', counts)
  }

  input.onProgress?.('contacts', counts)
  const contacts = new Map<string, string>()
  for (const contact of await input.reader.contacts()) {
    const companyId = contact.companyExternalId ? companies.get(contact.companyExternalId) : null
    const result = await create(`contact:${contact.externalId}`, 'contact', {
      displayName: contact.name,
      ...(contact.phone ? { phone: contact.phone } : {}),
      ...(contact.email ? { email: contact.email } : {}),
      ...(companyId ? { companyId } : {}),
    })
    const nativeId = result ? idOf(result) : null
    if (nativeId) {
      contacts.set(contact.externalId, nativeId)
      counts.contacts += 1
    } else counts.skipped += 1
    if (counts.contacts % 50 === 0) input.onProgress?.('contacts', counts)
  }

  input.onProgress?.('deals', counts)
  for (const deal of await input.reader.deals()) {
    const place =
      deal.pipelineId && deal.stageId
        ? stageMap.get(`${deal.pipelineId}\0${deal.stageId}`)
        : undefined
    if (!place) {
      // A deal whose pipeline or stage the source no longer lists has nowhere to stand.
      counts.skipped += 1
      continue
    }
    const contactId = deal.contactExternalId ? contacts.get(deal.contactExternalId) : null
    const companyId = deal.companyExternalId ? companies.get(deal.companyExternalId) : null
    const result = await create(`deal:${deal.externalId}`, 'deal', {
      name: deal.name,
      pipelineId: place.pipelineId,
      stageId: place.stageId,
      ...(deal.amountMinor !== null && deal.currency
        ? { amountMinor: deal.amountMinor, currency: deal.currency }
        : {}),
      ...(contactId ? { contactId } : {}),
      ...(companyId ? { companyId } : {}),
    })
    if (result && idOf(result)) counts.deals += 1
    else counts.skipped += 1
    if (counts.deals % 50 === 0) input.onProgress?.('deals', counts)
  }
  return counts
}

// --- Routes ---------------------------------------------------------------------------------

export type CrmImportDeps = Pick<SourceRouteDeps, 'access' | 'now'> & {
  runtime: IntegrationRuntime
  records: NativeRecords | undefined
  restEgress: EgressPolicy
  restTransport?: RestTransport | undefined
  amoTransport?: AmoTransport | undefined
  oauthClients?: OAuthClients | undefined
  /** Test seam: replaces the provider readers. */
  readerFor?: (connection: Connection) => CrmImportReader | null
}

const PROVIDER_LABEL = { amocrm: 'amoCRM', bitrix24: 'Битрикс24' } as const

const importable = (connection: Connection): 'amocrm' | 'bitrix24' | null => {
  if (connection.health.status === 'disconnected') return null
  const provider = crmProviderKey(connection)
  return provider === 'amocrm' || provider === 'bitrix24' ? provider : null
}

export function registerCrmImportRoutes(app: Hono<Env>, deps: CrmImportDeps): void {
  const base = '/workspaces/:workspaceId/crm-import'
  // One run per workspace at a time; the last result stays visible until the next run.
  const jobs = new Map<string, CrmImportJob>()

  app.get(base, async (c) => {
    const { repo } = await deps.access(c, 'records.write')
    const sources = (await repo.listConnections()).flatMap((connection) => {
      const provider = importable(connection)
      return provider
        ? [{ connectionId: connection.id, provider, name: connection.displayName }]
        : []
    })
    return c.json({
      sources,
      job: jobs.get(repo.workspaceId) ?? null,
      maxRows: CRM_IMPORT_MAX_ROWS,
    })
  })

  app.post(base, async (c) => {
    const { repo, role } = await deps.access(c, 'records.write')
    if (role !== 'owner' && role !== 'admin')
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const records = deps.records
    if (!records) throw new HttpError(503, 'CRM_IMPORT_UNAVAILABLE', 'errors.internal')
    const body = await jsonObject(c)
    const connectionId = typeof body['connectionId'] === 'string' ? body['connectionId'] : ''
    if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(connectionId))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        connectionId: 'INVALID',
      })
    const connection = await repo.getConnection(connectionId)
    const provider = connection ? importable(connection) : null
    if (!connection || !provider)
      throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
    const running = jobs.get(repo.workspaceId)
    if (running?.status === 'running')
      throw new HttpError(409, 'CRM_IMPORT_RUNNING', 'errors.conflict')
    const gatewayDeps: GatewayDeps = {
      credentials: () =>
        deps.runtime.vault.get(repo, {
          workspaceId: repo.workspaceId,
          connectionId: connection.id,
        }),
      credentialStore: deps.runtime.credentialStore(repo, connection),
      oauthKey: `${repo.workspaceId}:${connection.id}`,
      now: deps.now,
      restEgress: deps.restEgress,
      restTransport: deps.restTransport,
      amoTransport: deps.amoTransport,
      oauthClients: deps.oauthClients,
    }
    const workspace = await repo.getWorkspace()
    let reader: CrmImportReader | null = deps.readerFor ? deps.readerFor(connection) : null
    if (!reader && provider === 'amocrm') {
      const amo = amoClientOf(connection, gatewayDeps)
      reader = amo
        ? amoImportReader(
            async (path, query) => (await amo()).get(path, query),
            workspace.baseCurrency,
          )
        : null
    }
    if (!reader && provider === 'bitrix24')
      reader = bitrixImportReader(bitrixCaller(connection, gatewayDeps, BITRIX_IMPORT_PATHS))
    if (!reader) throw new HttpError(422, 'CRM_IMPORT_UNSUPPORTED', 'errors.validation')
    const userId = c.get('userId') ?? ''
    const job: CrmImportJob = {
      connectionId,
      provider,
      status: 'running',
      step: null,
      counts: { pipelines: 0, companies: 0, contacts: 0, deals: 0, skipped: 0 },
      error: null,
      startedAt: deps.now().toISOString(),
      finishedAt: null,
    }
    jobs.set(repo.workspaceId, job)
    const done = runCrmImport({
      records,
      workspaceId: repo.workspaceId,
      actorId: userId,
      connection,
      providerLabel: PROVIDER_LABEL[provider],
      pipelines: crmPipelinesOf(connection),
      reader,
      now: deps.now,
      onProgress: (step, counts) => {
        job.step = step
        job.counts = { ...counts }
      },
    })
      .then((counts) => {
        job.counts = counts
        job.status = 'done'
      })
      .catch((error: unknown) => {
        job.status = 'failed'
        job.error =
          error instanceof Error && /^[A-Z_]{3,60}$/.test(error.message)
            ? error.message
            : 'CRM_IMPORT_FAILED'
        console.warn('[api] crm import failed', error instanceof Error ? error.name : 'unknown')
      })
      .finally(() => {
        job.step = null
        job.finishedAt = deps.now().toISOString()
      })
    // Tests and small CRMs finish within the request; big ones keep running and are polled.
    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 1500))])
    return c.json({ job }, 202)
  })
}
