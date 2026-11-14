import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import {
  crmDisplayName,
  defaultForecastCategory,
  emptyNativeRecordsState,
  reduceNativeRecords,
  type CrmAssociation,
  type CrmAuditEvent,
  type CrmAuditOrigin,
  type CrmCompany,
  type CrmContact,
  type CrmDeal,
  type CrmObjectType,
  type CrmPipeline,
  type CrmPropertyDefinition,
  type CrmPropertyType,
  type CrmPropertyValues,
  type CrmRecord,
  multiValues,
  type CrmStage,
  type CrmTag,
  type NativeAssociation,
  type NativeAuditEvent,
  type NativeCommand,
  type NativeCommandContext,
  type NativeCompany,
  type NativeContact,
  type NativeDeal,
  type NativePipeline,
  type NativePropertyType,
  type NativePropertyValue,
  type NativeRecordsState,
  type NativeStage,
} from '@aera/domain'
import { crmCabinetState } from './crm-schema'
import type { CrmListQuery, CrmStore } from './crm-store'
import type { NativeRecordsStore } from './native-records-store'
import type { AeraDatabase } from './store'

/**
 * Cabinet `/records` commands persist in the Claude CRM tables. `native_*` is not written.
 * Views, merges and idempotent replays sit in `crm_cabinet_state` because the CRM schema has
 * no columns for them. Shared fields (name, amount, stage, owner) are read back from `crm_*`.
 */

export interface CabinetOverlay {
  load(workspaceId: string): Promise<NativeRecordsState | null>
  save(workspaceId: string, state: NativeRecordsState): Promise<void>
}

export class MemoryCabinetOverlay implements CabinetOverlay {
  private readonly data = new Map<string, NativeRecordsState>()

  async load(workspaceId: string) {
    const state = this.data.get(workspaceId)
    return state ? structuredClone(state) : null
  }

  async save(workspaceId: string, state: NativeRecordsState) {
    this.data.set(workspaceId, structuredClone(state))
  }
}

export class DrizzleCabinetOverlay implements CabinetOverlay {
  /** Parsed documents by workspace; reused while the stored row has not changed. */
  private readonly cache = new Map<string, { updatedAt: string; document: NativeRecordsState }>()

  constructor(
    private readonly db: AeraDatabase,
    private readonly cacheSize = 20,
  ) {}

  /** The returned document is shared: callers clone it before changing anything. */
  async load(workspaceId: string) {
    const [head] = await this.db
      .select({ updatedAt: crmCabinetState.updatedAt })
      .from(crmCabinetState)
      .where(eq(crmCabinetState.workspaceId, workspaceId))
    if (!head) return null
    const cached = this.cache.get(workspaceId)
    if (cached && cached.updatedAt === head.updatedAt) {
      this.cache.delete(workspaceId)
      this.cache.set(workspaceId, cached)
      return cached.document
    }
    const [row] = await this.db
      .select()
      .from(crmCabinetState)
      .where(eq(crmCabinetState.workspaceId, workspaceId))
    if (!row) return null
    this.remember(workspaceId, row.updatedAt, row.document as NativeRecordsState)
    return row.document as NativeRecordsState
  }

  async save(workspaceId: string, state: NativeRecordsState) {
    const updatedAt = new Date().toISOString()
    const [row] = await this.db
      .insert(crmCabinetState)
      .values({ workspaceId, document: state, updatedAt })
      .onConflictDoUpdate({
        target: crmCabinetState.workspaceId,
        set: { document: state, updatedAt },
      })
      .returning({ updatedAt: crmCabinetState.updatedAt })
    if (row) this.remember(workspaceId, row.updatedAt, state)
  }

  private remember(workspaceId: string, updatedAt: string, document: NativeRecordsState) {
    this.cache.delete(workspaceId)
    this.cache.set(workspaceId, { updatedAt, document })
    while (this.cache.size > this.cacheSize) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }
}

class SerialQueue {
  private chain = Promise.resolve()
  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn, fn)
    this.chain = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}

export class CrmNativeRecordsStore implements NativeRecordsStore {
  private readonly queues = new Map<string, SerialQueue>()

  constructor(
    private readonly crm: CrmStore,
    private readonly overlay: CabinetOverlay,
  ) {}

  async run(workspaceId: string, command: NativeCommand, ctx: NativeCommandContext) {
    const queue = this.queues.get(workspaceId) ?? new SerialQueue()
    this.queues.set(workspaceId, queue)
    return queue.enqueue(async () => {
      const loaded = ((await this.overlay.load(workspaceId)) ??
        emptyNativeRecordsState()) as BridgeState
      // Reads never change the document, so they work on the shared copy; writes on their own.
      const readOnly = READ_ONLY(command)
      const current = readOnly ? loaded : structuredClone(loaded)
      // Only records changed since the last pass are read from the CRM store, so a request
      // costs the same with 100 deals or 100 000.
      const absorbed = await absorbCrm(this.crm, workspaceId, current, loaded.crmSync ?? {})
      const before = readOnly ? null : fingerprints(current)
      const knownLinks = new Set(current.associations.map((link) => link.id))
      const next = reduceNativeRecords(current, command, ctx)
      await dropAssociations(this.crm, workspaceId, current, next.state, ctx)
      const knownAudit = new Set(loaded.audit.map((event) => event.id))
      const touched = before ? changedRows(before, next.state) : new Set<string>()
      await projectCrm(this.crm, workspaceId, next.state, ctx, knownAudit, touched, knownLinks, {
        structure: !readOnly,
      })
      // A read that found nothing new leaves the stored document as it was.
      const moved =
        absorbed.sync.records !== loaded.crmSync?.records ||
        absorbed.sync.links !== loaded.crmSync?.links
      if (absorbed.changed || moved || touched.size || !readOnly) {
        const saved: BridgeState = { ...next.state, crmSync: absorbed.sync }
        await this.overlay.save(workspaceId, saved)
      }
      return next.result
    })
  }
}

/** The cabinet document plus the CRM watermarks it has absorbed up to. */
type BridgeState = NativeRecordsState & { crmSync?: CrmSync }
/** `stageClock`: every deal in the document carries the time it entered its stage. */
type CrmSync = { records?: string; links?: string; stageClock?: true }

/** Reruns a little of the recent past: a write committed late is still picked up. */
const SYNC_OVERLAP_MS = 5 * 60_000

const READ_ONLY = (command: NativeCommand) =>
  command.type === 'list' ||
  command.type === 'get' ||
  command.type === 'audit' ||
  command.type === 'export' ||
  command.type === 'funnel' ||
  (command.type === 'import' && command.dryRun) ||
  command.type === 'duplicates' ||
  (command.type === 'associate' && command.op === 'list') ||
  (command.type === 'views' && (command.op === 'list' || command.op === 'get'))

function fingerprints(state: NativeRecordsState) {
  const out = new Map<string, string>()
  for (const row of state.contacts) out.set(`contact:${row.id}`, JSON.stringify(row))
  for (const row of state.companies) out.set(`company:${row.id}`, JSON.stringify(row))
  for (const row of state.deals) out.set(`deal:${row.id}`, JSON.stringify(row))
  return out
}

/** Records the command created or changed; only these are written back to the CRM store. */
function changedRows(before: Map<string, string>, state: NativeRecordsState) {
  const out = new Set<string>()
  const check = (key: string, row: unknown) => {
    if (before.get(key) !== JSON.stringify(row)) out.add(key)
  }
  for (const row of state.contacts) check(`contact:${row.id}`, row)
  for (const row of state.companies) check(`company:${row.id}`, row)
  for (const row of state.deals) check(`deal:${row.id}`, row)
  return out
}

const PROPERTY_TYPE: Record<NativePropertyType, CrmPropertyType> = {
  string: 'text',
  textarea: 'textarea',
  number: 'number',
  boolean: 'boolean',
  date: 'date',
  datetime: 'datetime',
  enum: 'enum',
  multi_enum: 'multi_enum',
  money: 'money',
  user: 'user',
  email: 'email',
  phone: 'phone',
  url: 'url',
}

async function listAll(
  crm: CrmStore,
  workspaceId: string,
  type: CrmObjectType,
  since: string | undefined,
) {
  const out: CrmRecord[] = []
  for (const deleted of ['exclude', 'only'] as const) {
    let cursor: string | undefined
    do {
      const query: CrmListQuery = {
        sort: 'updatedAt',
        direction: 'asc',
        limit: 100,
        deleted,
        ...(since ? { updatedSince: since } : {}),
        ...(cursor ? { cursor } : {}),
      }
      const page = await crm.listRecords(workspaceId, type, query)
      out.push(...page.items)
      cursor = page.nextCursor ?? undefined
    } while (cursor)
  }
  return out
}

async function absorbCrm(
  crm: CrmStore,
  workspaceId: string,
  state: NativeRecordsState,
  sync: CrmSync,
): Promise<{ changed: number; sync: CrmSync }> {
  let changed = 0
  const since = (value: string | undefined) =>
    value ? new Date(Date.parse(value) - SYNC_OVERLAP_MS).toISOString() : undefined
  let newest = sync.records
  const seen = (record: CrmRecord) => {
    if (!newest || Date.parse(record.updatedAt) > Date.parse(newest)) newest = record.updatedAt
  }
  const tags = await crm.listTags(workspaceId)
  const tagName = new Map(tags.map((tag) => [tag.id, tag.name]))
  const contactsById = new Map(state.contacts.map((row) => [row.id, row]))
  for (const record of await listAll(crm, workspaceId, 'contact', since(sync.records))) {
    if (record.objectType !== 'contact') continue
    seen(record)
    const mapped = contactFromCrm(record, tagName)
    const current = contactsById.get(record.id)
    if (!current) {
      state.contacts.push(mapped)
      contactsById.set(mapped.id, mapped)
      changed++
    } else if (record.version !== current.version) {
      changed++
      current.displayName = mapped.displayName
      current.email = mapped.email
      current.phone = mapped.phone
      current.ownerId = mapped.ownerId
      current.companyId = mapped.companyId
      current.tags = mapped.tags
      current.deletedAt = mapped.deletedAt
      current.updatedAt = mapped.updatedAt
      current.version = mapped.version
    }
  }
  const companiesById = new Map(state.companies.map((row) => [row.id, row]))
  for (const record of await listAll(crm, workspaceId, 'company', since(sync.records))) {
    if (record.objectType !== 'company') continue
    seen(record)
    const mapped = companyFromCrm(record, tagName)
    const current = companiesById.get(record.id)
    if (!current) {
      state.companies.push(mapped)
      companiesById.set(mapped.id, mapped)
      changed++
    } else if (record.version !== current.version) {
      changed++
      current.name = mapped.name
      current.domain = mapped.domain
      current.ownerId = mapped.ownerId
      current.tags = mapped.tags
      current.deletedAt = mapped.deletedAt
      current.updatedAt = mapped.updatedAt
      current.version = mapped.version
    }
  }
  const pipelines = await crm.listPipelines(workspaceId)
  const stages = await crm.listStages(workspaceId)
  for (const pipeline of pipelines) {
    const current = state.pipelines.find((row) => row.id === pipeline.id)
    const archived = Boolean(pipeline.archivedAt)
    if (!current) {
      changed++
      state.pipelines.push({
        id: pipeline.id,
        version: 1,
        name: pipeline.name,
        archived,
        deletedAt: null,
        createdAt: pipeline.createdAt,
        updatedAt: pipeline.updatedAt,
      })
    } else if (pipeline.updatedAt !== current.updatedAt) {
      changed++
      current.name = pipeline.name
      current.archived = archived
      current.updatedAt = pipeline.updatedAt
    }
  }
  for (const stage of stages) {
    const known = state.stages.find((row) => row.id === stage.id)
    if (known) {
      // Rows saved before stages had a kind pick it up from the CRM table.
      if (known.kind === undefined && stage.kind !== 'open') {
        known.kind = stage.kind
        changed++
      }
      continue
    }
    changed++
    state.stages.push({
      id: stage.id,
      pipelineId: stage.pipelineId,
      version: 1,
      name: stage.name,
      position: stage.position,
      kind: stage.kind,
      createdAt: stage.createdAt,
      updatedAt: stage.updatedAt,
    })
  }
  const dealsById = new Map(state.deals.map((row) => [row.id, row]))
  // Documents cached before deals carried their stage clock read every deal once more.
  const dealSince = sync.stageClock ? since(sync.records) : since(undefined)
  for (const record of await listAll(crm, workspaceId, 'deal', dealSince)) {
    if (record.objectType !== 'deal') continue
    seen(record)
    const mapped = dealFromCrm(record, tagName)
    const current = dealsById.get(record.id)
    if (!current) {
      state.deals.push(mapped)
      dealsById.set(mapped.id, mapped)
      changed++
    } else if (record.version !== current.version || current.stageChangedAt === undefined) {
      changed++
      current.name = mapped.name
      current.stageChangedAt = mapped.stageChangedAt ?? null
      current.amountMinor = mapped.amountMinor
      current.currency = mapped.currency
      current.ownerId = mapped.ownerId
      current.pipelineId = mapped.pipelineId
      current.stageId = mapped.stageId
      current.closeDate = mapped.closeDate
      current.lostReason = mapped.lostReason ?? null
      current.source = mapped.source ?? null
      current.tags = mapped.tags
      current.deletedAt = mapped.deletedAt
      current.updatedAt = mapped.updatedAt
      current.version = mapped.version
    }
  }
  const links = await crm.listWorkspaceAssociations(workspaceId, since(sync.links))
  changed += absorbAssociations(state, links)
  let newestLink = sync.links
  for (const link of links)
    if (!newestLink || Date.parse(link.createdAt) > Date.parse(newestLink))
      newestLink = link.createdAt
  return {
    changed,
    sync: {
      ...(newest ? { records: newest } : {}),
      ...(newestLink ? { links: newestLink } : {}),
      stageClock: true,
    },
  }
}

const NATIVE_PAIR: Record<string, { type: NativeAssociation['type']; flip: boolean }> = {
  'contact:company': { type: 'contact_company', flip: false },
  'company:contact': { type: 'contact_company', flip: true },
  'contact:deal': { type: 'contact_deal', flip: false },
  'deal:contact': { type: 'contact_deal', flip: true },
  'company:deal': { type: 'company_deal', flip: false },
  'deal:company': { type: 'company_deal', flip: true },
}

/**
 * Links made outside the cabinet (inbox, booking, imports) live only in the CRM store; bring
 * them in so the client card and the deal show who they belong to.
 */
function absorbAssociations(state: NativeRecordsState, links: readonly CrmAssociation[]): number {
  if (!links.length) return 0
  let added = 0
  const pair = (a: string, b: string) => (a < b ? `${a}\0${b}` : `${b}\0${a}`)
  const known = new Set(state.associations.map((link) => pair(link.fromId, link.toId)))
  const alive = new Set(
    [
      ...state.contacts.map((row) => ['contact', row] as const),
      ...state.companies.map((row) => ['company', row] as const),
      ...state.deals.map((row) => ['deal', row] as const),
    ]
      .filter(([, row]) => !row.deletedAt)
      .map(([object, row]) => `${object}:${row.id}`),
  )
  const live = (object: string, id: string) => alive.has(`${object}:${id}`)
  const deals = new Map(state.deals.map((row) => [row.id, row]))
  for (const link of links) {
    const shape = NATIVE_PAIR[`${link.fromType}:${link.toType}`]
    if (!shape || known.has(pair(link.fromId, link.toId))) continue
    if (!live(link.fromType, link.fromId) || !live(link.toType, link.toId)) continue
    const [from, to] = shape.flip
      ? [
          { object: link.toType, id: link.toId },
          { object: link.fromType, id: link.fromId },
        ]
      : [
          { object: link.fromType, id: link.fromId },
          { object: link.toType, id: link.toId },
        ]
    state.associations.push({
      id: link.id,
      type: shape.type,
      fromObject: from.object as NativeAssociation['fromObject'],
      fromId: from.id,
      toObject: to.object as NativeAssociation['toObject'],
      toId: to.id,
      createdAt: link.createdAt,
    })
    known.add(pair(link.fromId, link.toId))
    added++
    if (to.object === 'deal') {
      const deal = deals.get(to.id)
      if (deal && from.object === 'contact' && !deal.contactId) deal.contactId = from.id
      if (deal && from.object === 'company' && !deal.companyId) deal.companyId = from.id
    }
  }
  return added
}

/** Links removed in the cabinet are removed from the CRM store too, or they would come back. */
async function dropAssociations(
  crm: CrmStore,
  workspaceId: string,
  before: NativeRecordsState,
  after: NativeRecordsState,
  ctx: NativeCommandContext,
) {
  const kept = new Set(after.associations.map((link) => link.id))
  for (const link of before.associations) {
    if (kept.has(link.id)) continue
    const dealId =
      link.toObject === 'deal' ? link.toId : link.fromObject === 'deal' ? link.fromId : null
    const otherId = dealId === link.toId ? link.fromId : link.toId
    const deal = dealId ? after.deals.find((row) => row.id === dealId) : undefined
    if (deal?.contactId === otherId) deal.contactId = null
    if (deal?.companyId === otherId) deal.companyId = null
    const rows = await crm.listAssociations(workspaceId, { type: link.fromObject, id: link.fromId })
    for (const row of rows)
      if (
        (row.fromId === link.fromId && row.toId === link.toId) ||
        (row.fromId === link.toId && row.toId === link.fromId)
      )
        await crm.deleteAssociation(workspaceId, row.id, ctx.now, [])
  }
}

function namesOf(tagIds: readonly string[], tagName: Map<string, string>) {
  return tagIds.map((id) => tagName.get(id) ?? id)
}

function contactFromCrm(record: CrmContact, tagName: Map<string, string>): NativeContact {
  return {
    id: record.id,
    version: record.version,
    displayName: crmDisplayName(record),
    email: record.email,
    phone: record.phone,
    ownerId: record.ownerUserId,
    companyId: record.primaryCompanyId,
    tags: namesOf(record.tagIds, tagName),
    archived: false,
    deletedAt: record.deletedAt,
    mergedIntoId: null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function companyFromCrm(record: CrmCompany, tagName: Map<string, string>): NativeCompany {
  return {
    id: record.id,
    version: record.version,
    name: record.name,
    domain: record.domain,
    ownerId: record.ownerUserId,
    tags: namesOf(record.tagIds, tagName),
    archived: false,
    deletedAt: record.deletedAt,
    mergedIntoId: null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function dealFromCrm(record: CrmDeal, tagName: Map<string, string>): NativeDeal {
  return {
    id: record.id,
    version: record.version,
    name: record.name,
    amountMinor: record.amountMinor,
    currency: record.currency,
    ownerId: record.ownerUserId,
    pipelineId: record.pipelineId,
    stageId: record.stageId,
    companyId: null,
    contactId: null,
    closeDate: record.expectedCloseDate,
    lostReason: record.lostReason ?? null,
    stageChangedAt: record.stageChangedAt,
    source: record.source ?? null,
    tags: namesOf(record.tagIds, tagName),
    archived: false,
    deletedAt: record.deletedAt,
    mergedIntoId: null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function splitName(displayName: string) {
  const parts = displayName.trim().split(/\s+/).filter(Boolean)
  return {
    firstName: parts[0] ?? null,
    lastName: parts.length > 1 ? parts.slice(1).join(' ') : null,
  }
}

function valuesFor(
  state: NativeRecordsState,
  object: 'contact' | 'company' | 'deal',
  id: string,
): CrmPropertyValues {
  const properties: CrmPropertyValues = {}
  for (const value of state.values) {
    if (value.recordObject !== object || value.recordId !== id) continue
    properties[value.key] = propertyJson(value)
  }
  return properties
}

function propertyJson(value: NativePropertyValue): CrmPropertyValues[string] {
  if (value.type === 'money') {
    return value.amountMinor === null
      ? null
      : { amountMinor: value.amountMinor, currency: value.currency ?? 'RUB' }
  }
  if (value.type === 'number') return value.valueNumber
  if (value.type === 'boolean') return value.valueBoolean
  if (value.type === 'multi_enum') return multiValues(value.valueText)
  return value.valueText
}

async function ensureTags(
  crm: CrmStore,
  workspaceId: string,
  names: readonly string[],
  at: string,
) {
  const ids: string[] = []
  for (const name of names) {
    const id = `tag_${createHash('sha256').update(`${workspaceId}\0${name.toLowerCase()}`).digest('hex').slice(0, 16)}`
    const tag: CrmTag = { id, workspaceId, name, color: null, createdAt: at }
    const stored = await crm.insertTag(tag, [])
    ids.push(stored.id)
  }
  return ids
}

function auditOrigin(origin: NativeAuditEvent['origin']): CrmAuditOrigin {
  return origin === 'AI' ? 'ai' : origin
}

async function projectCrm(
  crm: CrmStore,
  workspaceId: string,
  state: NativeRecordsState,
  ctx: NativeCommandContext,
  knownAudit: Set<string>,
  touched: ReadonlySet<string>,
  knownLinks: ReadonlySet<string>,
  options: { structure: boolean },
) {
  // Pipelines and property definitions only change through write commands.
  if (options.structure) {
    await projectPipelines(crm, workspaceId, state)
    await projectProperties(crm, workspaceId, state)
  }
  for (const company of state.companies)
    if (touched.has(`company:${company.id}`))
      await projectCompany(crm, workspaceId, state, company, ctx)
  for (const contact of state.contacts)
    if (touched.has(`contact:${contact.id}`))
      await projectContact(crm, workspaceId, state, contact, ctx)
  for (const deal of state.deals)
    if (touched.has(`deal:${deal.id}`)) await projectDeal(crm, workspaceId, state, deal, ctx)
  for (const association of state.associations)
    if (!knownLinks.has(association.id))
      await projectAssociation(crm, workspaceId, association, ctx)
  const fresh = state.audit.filter((event) => !knownAudit.has(event.id))
  if (fresh.length) {
    const events: CrmAuditEvent[] = fresh.map((event) => ({
      id: event.id,
      workspaceId,
      at: event.at,
      actorId: event.actorId,
      origin: auditOrigin(event.origin),
      correlationId: event.correlationId,
      action: `records.${event.action}`,
      objectType: event.object,
      objectId: event.objectId,
      before: jsonRecord(event.before),
      after: jsonRecord(event.after),
    }))
    await crm.appendAudit(events)
  }
}

function jsonRecord(value: unknown): Record<string, CrmPropertyValues[string]> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, CrmPropertyValues[string]>
}

async function projectPipelines(crm: CrmStore, workspaceId: string, state: NativeRecordsState) {
  const existing = await crm.listPipelines(workspaceId)
  const existingStages = await crm.listStages(workspaceId)
  let defaultAssigned = existing.some((pipeline) => pipeline.isDefault)
  for (const [index, pipeline] of state.pipelines.entries()) {
    const found = existing.find((row) => row.id === pipeline.id)
    const active = !pipeline.archived && !pipeline.deletedAt
    const isDefault = found ? found.isDefault && active : active && !defaultAssigned
    if (!found && isDefault) defaultAssigned = true
    const row: CrmPipeline = {
      id: pipeline.id,
      workspaceId,
      name: pipeline.name,
      position: found?.position ?? index,
      isDefault,
      archivedAt: active ? null : (pipeline.deletedAt ?? pipeline.updatedAt),
      createdAt: pipeline.createdAt,
      updatedAt: pipeline.updatedAt,
    }
    const stages = stagesFor(workspaceId, pipeline, state.stages, existingStages)
    if (!found) await crm.insertPipeline(row, stages, [])
    else {
      await crm.updatePipeline(row, [])
      const have = new Set(
        existingStages.filter((stage) => stage.pipelineId === pipeline.id).map((stage) => stage.id),
      )
      for (const stage of stages) {
        if (!have.has(stage.id)) await crm.insertStage(stage, [])
      }
      const updates = stages.filter((stage) => have.has(stage.id))
      if (updates.length) await crm.updateStages(updates, [])
      for (const stage of existingStages.filter((item) => item.pipelineId === pipeline.id)) {
        if (state.stages.some((item) => item.id === stage.id)) continue
        const used = await crm.countDealsInStage(workspaceId, stage.id)
        if (used === 0) await crm.deleteStage(workspaceId, stage.id, [])
      }
    }
  }
}

function stagesFor(
  workspaceId: string,
  pipeline: NativePipeline,
  stages: readonly NativeStage[],
  existing: readonly CrmStage[],
): CrmStage[] {
  return stages
    .filter((stage) => stage.pipelineId === pipeline.id)
    .map((stage) => {
      const previous = existing.find((item) => item.id === stage.id)
      const kind = stage.kind ?? previous?.kind ?? 'open'
      return {
        id: stage.id,
        workspaceId,
        pipelineId: pipeline.id,
        name: stage.name,
        position: stage.position,
        kind,
        probability: previous?.probability ?? null,
        forecastCategory:
          previous && previous.kind === kind
            ? previous.forecastCategory
            : defaultForecastCategory(kind),
        createdAt: stage.createdAt,
        updatedAt: stage.updatedAt,
      }
    })
}

async function projectProperties(crm: CrmStore, workspaceId: string, state: NativeRecordsState) {
  const existing = await crm.listProperties(workspaceId)
  for (const [index, property] of state.properties.entries()) {
    const definition: CrmPropertyDefinition = {
      id: property.id,
      workspaceId,
      objectType: property.appliesTo,
      key: property.key,
      label: property.label,
      type: PROPERTY_TYPE[property.type],
      options: property.options.map((option) => ({ value: option, label: option })),
      required: property.required,
      position: index,
      archivedAt: property.archived ? property.updatedAt : null,
      createdAt: property.createdAt,
      updatedAt: property.updatedAt,
    }
    const found = existing.find((row) => row.id === property.id)
    if (!found) await crm.insertProperty(definition, [])
    else await crm.updateProperty(definition, [])
  }
}

async function projectCompany(
  crm: CrmStore,
  workspaceId: string,
  state: NativeRecordsState,
  row: NativeCompany,
  ctx: NativeCommandContext,
) {
  const existing = await crm.getRecord(workspaceId, 'company', row.id)
  const tagIds = await ensureTags(crm, workspaceId, row.tags, row.updatedAt)
  const record: CrmCompany = {
    objectType: 'company',
    id: row.id,
    workspaceId,
    ownerUserId: row.ownerId,
    properties: valuesFor(state, 'company', row.id),
    tagIds,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    createdBy: existing?.createdBy ?? ctx.actorId,
    updatedBy: ctx.actorId,
    deletedAt: row.deletedAt,
    name: row.name,
    domain: row.domain,
    industry: existing?.objectType === 'company' ? existing.industry : null,
    phone: existing?.objectType === 'company' ? existing.phone : null,
  }
  await upsert(crm, existing, record, row)
}

async function projectContact(
  crm: CrmStore,
  workspaceId: string,
  state: NativeRecordsState,
  row: NativeContact,
  ctx: NativeCommandContext,
) {
  const existing = await crm.getRecord(workspaceId, 'contact', row.id)
  const tagIds = await ensureTags(crm, workspaceId, row.tags, row.updatedAt)
  const name = splitName(row.displayName)
  const record: CrmContact = {
    objectType: 'contact',
    id: row.id,
    workspaceId,
    ownerUserId: row.ownerId,
    properties: valuesFor(state, 'contact', row.id),
    tagIds,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    createdBy: existing?.createdBy ?? ctx.actorId,
    updatedBy: ctx.actorId,
    deletedAt: row.deletedAt,
    firstName: name.firstName,
    lastName: name.lastName,
    email: row.email,
    phone: row.phone,
    jobTitle: existing?.objectType === 'contact' ? existing.jobTitle : null,
    primaryCompanyId: row.companyId,
  }
  await upsert(crm, existing, record, row)
  if (row.companyId) {
    await link(crm, workspaceId, ctx, {
      id: `asc_${row.id}_company`,
      fromType: 'contact',
      fromId: row.id,
      toType: 'company',
      toId: row.companyId,
      label: 'contact_company',
      at: row.updatedAt,
    })
  }
}

async function projectDeal(
  crm: CrmStore,
  workspaceId: string,
  state: NativeRecordsState,
  row: NativeDeal,
  ctx: NativeCommandContext,
) {
  if (!row.pipelineId || !row.stageId) return
  const existing = await crm.getRecord(workspaceId, 'deal', row.id)
  const stageKind = state.stages.find((stage) => stage.id === row.stageId)?.kind ?? 'open'
  const closed = stageKind !== 'open'
  const tagIds = await ensureTags(crm, workspaceId, row.tags, row.updatedAt)
  const record: CrmDeal = {
    objectType: 'deal',
    id: row.id,
    workspaceId,
    ownerUserId: row.ownerId,
    properties: valuesFor(state, 'deal', row.id),
    tagIds,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    createdBy: existing?.createdBy ?? ctx.actorId,
    updatedBy: ctx.actorId,
    deletedAt: row.deletedAt,
    name: row.name,
    pipelineId: row.pipelineId,
    stageId: row.stageId,
    amountMinor: row.amountMinor,
    currency: row.currency ?? 'RUB',
    amountSource:
      row.amountSource ?? (existing?.objectType === 'deal' ? existing.amountSource : 'manual'),
    expectedCloseDate: row.closeDate,
    stageChangedAt:
      existing?.objectType === 'deal' && existing.stageId === row.stageId
        ? existing.stageChangedAt
        : row.updatedAt,
    // Won and lost stages close the deal; plans and forecasts count it from this moment.
    closedAt: closed
      ? existing?.objectType === 'deal' && existing.closedAt && existing.stageId === row.stageId
        ? existing.closedAt
        : row.updatedAt
      : null,
    lostReason: row.lostReason ?? null,
    source: row.source ?? null,
  }
  await upsert(crm, existing, record, row)
  if (row.companyId) {
    await link(crm, workspaceId, ctx, {
      id: `asc_${row.id}_company`,
      fromType: 'deal',
      fromId: row.id,
      toType: 'company',
      toId: row.companyId,
      label: 'company_deal',
      at: row.updatedAt,
    })
  }
  if (row.contactId) {
    await link(crm, workspaceId, ctx, {
      id: `asc_${row.id}_contact`,
      fromType: 'deal',
      fromId: row.id,
      toType: 'contact',
      toId: row.contactId,
      label: 'contact_deal',
      at: row.updatedAt,
    })
  }
}

async function upsert(
  crm: CrmStore,
  existing: CrmRecord | undefined,
  record: CrmRecord,
  row: { version: number },
) {
  if (!existing) {
    await crm.insertRecord(record, [])
    return
  }
  if (existing.version === record.version && existing.updatedAt === record.updatedAt) return
  const expected = existing.version
  if (record.version <= expected) record.version = expected + 1
  row.version = record.version
  const updated = await crm.updateRecord(record, expected, [])
  if (updated.kind === 'conflict') {
    record.version = updated.current.version + 1
    row.version = record.version
    await crm.updateRecord(record, updated.current.version, [])
  }
}

async function link(
  crm: CrmStore,
  workspaceId: string,
  ctx: NativeCommandContext,
  input: {
    id: string
    fromType: string
    fromId: string
    toType: string
    toId: string
    label: string
    at: string
  },
) {
  const association: CrmAssociation = {
    id: input.id,
    workspaceId,
    fromType: input.fromType,
    fromId: input.fromId,
    toType: input.toType,
    toId: input.toId,
    label: input.label,
    createdAt: input.at,
    createdBy: ctx.actorId,
    deletedAt: null,
  }
  await crm.insertAssociation(association, [])
}

async function projectAssociation(
  crm: CrmStore,
  workspaceId: string,
  row: NativeAssociation,
  ctx: NativeCommandContext,
) {
  await link(crm, workspaceId, ctx, {
    id: row.id,
    fromType: row.fromObject,
    fromId: row.fromId,
    toType: row.toObject,
    toId: row.toId,
    label: row.type,
    at: row.createdAt,
  })
}
