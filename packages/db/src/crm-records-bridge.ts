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
  constructor(private readonly db: AeraDatabase) {}

  async load(workspaceId: string) {
    const [row] = await this.db
      .select()
      .from(crmCabinetState)
      .where(eq(crmCabinetState.workspaceId, workspaceId))
    if (!row) return null
    return row.document as NativeRecordsState
  }

  async save(workspaceId: string, state: NativeRecordsState) {
    const updatedAt = new Date().toISOString()
    await this.db
      .insert(crmCabinetState)
      .values({ workspaceId, document: state, updatedAt })
      .onConflictDoUpdate({
        target: crmCabinetState.workspaceId,
        set: { document: state, updatedAt },
      })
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
      const loaded = (await this.overlay.load(workspaceId)) ?? emptyNativeRecordsState()
      const current = structuredClone(loaded)
      await absorbCrm(this.crm, workspaceId, current)
      const next = reduceNativeRecords(current, command, ctx)
      await dropAssociations(this.crm, workspaceId, current, next.state, ctx)
      const knownAudit = new Set(loaded.audit.map((event) => event.id))
      await projectCrm(this.crm, workspaceId, next.state, ctx, knownAudit)
      await this.overlay.save(workspaceId, next.state)
      return next.result
    })
  }
}

const PROPERTY_TYPE: Record<NativePropertyType, CrmPropertyType> = {
  string: 'text',
  number: 'number',
  boolean: 'boolean',
  date: 'date',
  enum: 'enum',
  money: 'money',
}

async function listAll(crm: CrmStore, workspaceId: string, type: CrmObjectType) {
  const out: CrmRecord[] = []
  for (const deleted of ['exclude', 'only'] as const) {
    let cursor: string | undefined
    do {
      const query: CrmListQuery = {
        sort: 'updatedAt',
        direction: 'asc',
        limit: 100,
        deleted,
        ...(cursor ? { cursor } : {}),
      }
      const page = await crm.listRecords(workspaceId, type, query)
      out.push(...page.items)
      cursor = page.nextCursor ?? undefined
    } while (cursor)
  }
  return out
}

async function absorbCrm(crm: CrmStore, workspaceId: string, state: NativeRecordsState) {
  const tags = await crm.listTags(workspaceId)
  const tagName = new Map(tags.map((tag) => [tag.id, tag.name]))
  for (const record of await listAll(crm, workspaceId, 'contact')) {
    if (record.objectType !== 'contact') continue
    const mapped = contactFromCrm(record, tagName)
    const current = state.contacts.find((row) => row.id === record.id)
    if (!current) state.contacts.push(mapped)
    else if (record.version !== current.version) {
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
  for (const record of await listAll(crm, workspaceId, 'company')) {
    if (record.objectType !== 'company') continue
    const mapped = companyFromCrm(record, tagName)
    const current = state.companies.find((row) => row.id === record.id)
    if (!current) state.companies.push(mapped)
    else if (record.version !== current.version) {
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
      current.name = pipeline.name
      current.archived = archived
      current.updatedAt = pipeline.updatedAt
    }
  }
  for (const stage of stages) {
    if (state.stages.some((row) => row.id === stage.id)) continue
    state.stages.push({
      id: stage.id,
      pipelineId: stage.pipelineId,
      version: 1,
      name: stage.name,
      position: stage.position,
      createdAt: stage.createdAt,
      updatedAt: stage.updatedAt,
    })
  }
  for (const record of await listAll(crm, workspaceId, 'deal')) {
    if (record.objectType !== 'deal') continue
    const mapped = dealFromCrm(record, tagName)
    const current = state.deals.find((row) => row.id === record.id)
    if (!current) state.deals.push(mapped)
    else if (record.version !== current.version) {
      current.name = mapped.name
      current.amountMinor = mapped.amountMinor
      current.currency = mapped.currency
      current.ownerId = mapped.ownerId
      current.pipelineId = mapped.pipelineId
      current.stageId = mapped.stageId
      current.closeDate = mapped.closeDate
      current.tags = mapped.tags
      current.deletedAt = mapped.deletedAt
      current.updatedAt = mapped.updatedAt
      current.version = mapped.version
    }
  }
  absorbAssociations(state, await crm.listWorkspaceAssociations(workspaceId))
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
function absorbAssociations(state: NativeRecordsState, links: readonly CrmAssociation[]) {
  const pair = (a: string, b: string) => (a < b ? `${a}\0${b}` : `${b}\0${a}`)
  const known = new Set(state.associations.map((link) => pair(link.fromId, link.toId)))
  const live = (object: string, id: string) =>
    (object === 'contact'
      ? state.contacts
      : object === 'company'
        ? state.companies
        : object === 'deal'
          ? state.deals
          : []
    ).some((row) => row.id === id && !row.deletedAt)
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
    if (to.object === 'deal') {
      const deal = state.deals.find((row) => row.id === to.id)
      if (deal && from.object === 'contact' && !deal.contactId) deal.contactId = from.id
      if (deal && from.object === 'company' && !deal.companyId) deal.companyId = from.id
    }
  }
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
) {
  await projectPipelines(crm, workspaceId, state)
  await projectProperties(crm, workspaceId, state)
  for (const company of state.companies) await projectCompany(crm, workspaceId, state, company, ctx)
  for (const contact of state.contacts) await projectContact(crm, workspaceId, state, contact, ctx)
  for (const deal of state.deals) await projectDeal(crm, workspaceId, state, deal, ctx)
  for (const association of state.associations)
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
      const kind = previous?.kind ?? 'open'
      return {
        id: stage.id,
        workspaceId,
        pipelineId: pipeline.id,
        name: stage.name,
        position: stage.position,
        kind,
        probability: previous?.probability ?? null,
        forecastCategory: previous?.forecastCategory ?? defaultForecastCategory(kind),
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
    amountSource: existing?.objectType === 'deal' ? existing.amountSource : 'manual',
    expectedCloseDate: row.closeDate,
    stageChangedAt:
      existing?.objectType === 'deal' && existing.stageId === row.stageId
        ? existing.stageChangedAt
        : row.updatedAt,
    closedAt: existing?.objectType === 'deal' ? existing.closedAt : null,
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
