import { randomUUID } from 'node:crypto'
import type { CrmIdempotency, CrmListQuery, CrmPage, CrmStore } from '@aera/db'
import {
  CRM_AMOUNT_SOURCES,
  CRM_CURRENCY,
  CRM_FORECAST_CATEGORIES,
  CRM_ID_PREFIX,
  CRM_PROPERTY_KEY,
  CRM_PROPERTY_TYPES,
  CRM_STAGE_KINDS,
  defaultForecastCategory,
  isCrmDate,
  isCrmEmail,
  isCrmPhone,
  normalizeCrmDomain,
  validateCrmProperties,
  type CrmActor,
  type CrmAmountSource,
  type CrmAssociation,
  type CrmAuditEvent,
  type CrmCompany,
  type CrmContact,
  type CrmDeal,
  type CrmForecastCategory,
  type CrmJsonValue,
  type CrmObjectType,
  type CrmPipeline,
  type CrmPropertyDefinition,
  type CrmPropertyOption,
  type CrmPropertyType,
  type CrmRecord,
  type CrmStage,
  type CrmStageKind,
  type CrmTag,
} from '@aera/domain'
import { HttpError } from './http'

/**
 * The only write path for native CRM records. Validates input, enforces pipeline/stage and
 * reference integrity inside the workspace, keeps versions and writes the audit event of every
 * change with its origin. Permissions are checked by the caller (routes, workflows) before.
 */

export type CrmServiceDeps = {
  store: CrmStore
  /** Active member user ids of a workspace: owners must be one of them. */
  members: (workspaceId: string) => Promise<readonly string[]>
  /** Base currency and locale of a workspace (deal default currency, default pipeline names). */
  workspace: (workspaceId: string) => Promise<{ baseCurrency: string; locale: string }>
  now?: () => Date
}

const invalid = (fields: Record<string, string>) =>
  new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', fields)
const notFound = () => new HttpError(404, 'NOT_FOUND', 'errors.notFound')

const newId = (prefix: string) => `${prefix}${randomUUID()}`

type Input = Record<string, unknown>

function optionalText(
  input: Input,
  key: string,
  max: number,
  problems: Record<string, string>,
): string | null | undefined {
  if (!(key in input)) return undefined
  const value = input[key]
  if (value === null) return null
  if (typeof value !== 'string' || value.length > max) {
    problems[key] = 'INVALID'
    return undefined
  }
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/** Only the keys whose values changed, for audit before/after. */
function diff(before: Record<string, unknown>, after: Record<string, unknown>) {
  const b: Record<string, CrmJsonValue> = {}
  const a: Record<string, CrmJsonValue> = {}
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue
    b[key] = (before[key] ?? null) as CrmJsonValue
    a[key] = (after[key] ?? null) as CrmJsonValue
  }
  return { before: b, after: a, changed: Object.keys(a).length > 0 }
}

const AUDIT_SKIP = new Set(['version', 'updatedAt', 'updatedBy', 'workspaceId'])

function snapshot(value: object): Record<string, CrmJsonValue> {
  const out: Record<string, CrmJsonValue> = {}
  for (const [key, item] of Object.entries(value))
    if (!AUDIT_SKIP.has(key)) out[key] = item as CrmJsonValue
  return out
}

const DEFAULT_STAGES: ReadonlyArray<{
  ru: string
  en: string
  kind: CrmStageKind
  probability: number
  forecastCategory: CrmForecastCategory
}> = [
  { ru: 'Новая', en: 'New', kind: 'open', probability: 10, forecastCategory: 'pipeline' },
  {
    ru: 'Квалификация',
    en: 'Qualified',
    kind: 'open',
    probability: 30,
    forecastCategory: 'pipeline',
  },
  {
    ru: 'Предложение',
    en: 'Proposal',
    kind: 'open',
    probability: 60,
    forecastCategory: 'best_case',
  },
  {
    ru: 'Согласование',
    en: 'Negotiation',
    kind: 'open',
    probability: 80,
    forecastCategory: 'commit',
  },
  { ru: 'Успешно', en: 'Won', kind: 'won', probability: 100, forecastCategory: 'closed_won' },
  {
    ru: 'Не реализована',
    en: 'Lost',
    kind: 'lost',
    probability: 0,
    forecastCategory: 'closed_lost',
  },
]

export type CrmRecordDetail = {
  record: CrmRecord
  associations: CrmAssociation[]
}

export class CrmService {
  private readonly now: () => Date

  constructor(private readonly deps: CrmServiceDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  get store(): CrmStore {
    return this.deps.store
  }

  private event(
    workspaceId: string,
    actor: CrmActor,
    at: string,
    action: string,
    objectType: string,
    objectId: string,
    before: Record<string, CrmJsonValue> | null,
    after: Record<string, CrmJsonValue> | null,
  ): CrmAuditEvent {
    return {
      id: newId(CRM_ID_PREFIX.audit),
      workspaceId,
      at,
      actorId: actor.userId,
      origin: actor.origin,
      correlationId: actor.correlationId ?? null,
      action,
      objectType,
      objectId,
      before,
      after,
    }
  }

  // -------------------------------------------------------------------------------------------
  // Pipelines and stages

  /** A workspace always has one pipeline to put deals in; the first read creates it. */
  async listPipelines(workspaceId: string): Promise<Array<CrmPipeline & { stages: CrmStage[] }>> {
    let pipelines = await this.deps.store.listPipelines(workspaceId)
    if (!pipelines.length) {
      const { locale } = await this.deps.workspace(workspaceId)
      await this.createPipeline(
        workspaceId,
        {
          name: locale.startsWith('ru') ? 'Продажи' : 'Sales',
          isDefault: true,
          stages: DEFAULT_STAGES.map((stage) => ({
            name: locale.startsWith('ru') ? stage.ru : stage.en,
            kind: stage.kind,
            probability: stage.probability,
            forecastCategory: stage.forecastCategory,
          })),
        },
        { userId: null, origin: 'system' },
      )
      pipelines = await this.deps.store.listPipelines(workspaceId)
    }
    const stages = await this.deps.store.listStages(workspaceId)
    return pipelines.map((pipeline) => ({
      ...pipeline,
      stages: stages.filter((stage) => stage.pipelineId === pipeline.id),
    }))
  }

  private parseStageInput(input: Input, problems: Record<string, string>, prefix = '') {
    const name = optionalText(input, 'name', 80, problems)
    let kind: CrmStageKind | undefined
    if ('kind' in input) {
      if ((CRM_STAGE_KINDS as readonly unknown[]).includes(input.kind))
        kind = input.kind as CrmStageKind
      else problems[`${prefix}kind`] = 'INVALID'
    }
    let probability: number | null | undefined
    if ('probability' in input) {
      const value = input.probability
      if (value === null) probability = null
      else if (Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 100)
        probability = value as number
      else problems[`${prefix}probability`] = 'INVALID'
    }
    let forecastCategory: CrmForecastCategory | undefined
    if ('forecastCategory' in input) {
      if ((CRM_FORECAST_CATEGORIES as readonly unknown[]).includes(input.forecastCategory))
        forecastCategory = input.forecastCategory as CrmForecastCategory
      else problems[`${prefix}forecastCategory`] = 'INVALID'
    }
    if (problems.name) problems[`${prefix}name`] = problems.name
    return { name, kind, probability, forecastCategory }
  }

  async createPipeline(
    workspaceId: string,
    input: Input,
    actor: CrmActor,
  ): Promise<CrmPipeline & { stages: CrmStage[] }> {
    const problems: Record<string, string> = {}
    const name = optionalText(input, 'name', 80, problems)
    if (!name) problems.name ??= 'REQUIRED'
    const rawStages = Array.isArray(input.stages) ? input.stages : null
    if (!rawStages || rawStages.length < 1 || rawStages.length > 30) problems.stages = 'INVALID'
    const at = this.now().toISOString()
    const existing = await this.deps.store.listPipelines(workspaceId)
    if (existing.filter((p) => !p.archivedAt).length >= 20) problems.pipelines = 'LIMIT'
    const pipeline: CrmPipeline = {
      id: newId(CRM_ID_PREFIX.pipeline),
      workspaceId,
      name: name ?? '',
      position: existing.length,
      isDefault: input.isDefault === true || existing.length === 0,
      archivedAt: null,
      createdAt: at,
      updatedAt: at,
    }
    const stages: CrmStage[] = (rawStages ?? []).map((raw, index) => {
      const item = raw && typeof raw === 'object' ? (raw as Input) : {}
      const parsed = this.parseStageInput(item, problems, `stages.${index}.`)
      if (!parsed.name) problems[`stages.${index}.name`] ??= 'REQUIRED'
      const kind = parsed.kind ?? 'open'
      return {
        id: newId(CRM_ID_PREFIX.stage),
        workspaceId,
        pipelineId: pipeline.id,
        name: parsed.name ?? '',
        position: index,
        kind,
        probability: parsed.probability ?? null,
        forecastCategory: parsed.forecastCategory ?? defaultForecastCategory(kind),
        createdAt: at,
        updatedAt: at,
      }
    })
    if (stages.length && !stages.some((stage) => stage.kind === 'open'))
      problems.stages = 'NO_OPEN_STAGE'
    if (Object.keys(problems).length) throw invalid(problems)
    await this.deps.store.insertPipeline(pipeline, stages, [
      this.event(workspaceId, actor, at, 'created', 'pipeline', pipeline.id, null, {
        ...snapshot(pipeline),
        stages: stages.map((stage) => stage.name),
      }),
    ])
    return { ...pipeline, stages }
  }

  private async pipelineWithStages(workspaceId: string, pipelineId: string) {
    const pipeline = (await this.deps.store.listPipelines(workspaceId)).find(
      (item) => item.id === pipelineId,
    )
    if (!pipeline) throw notFound()
    return { pipeline, stages: await this.deps.store.listStages(workspaceId, pipelineId) }
  }

  async updatePipeline(workspaceId: string, pipelineId: string, input: Input, actor: CrmActor) {
    const { pipeline, stages } = await this.pipelineWithStages(workspaceId, pipelineId)
    const problems: Record<string, string> = {}
    const name = optionalText(input, 'name', 80, problems)
    if ('name' in input && !name) problems.name ??= 'REQUIRED'
    if ('isDefault' in input && input.isDefault !== true) problems.isDefault = 'INVALID'
    if ('archived' in input && typeof input.archived !== 'boolean') problems.archived = 'INVALID'
    if (Object.keys(problems).length) throw invalid(problems)
    const at = this.now().toISOString()
    const archived = input.archived === true
    if (archived && pipeline.isDefault)
      throw new HttpError(409, 'DEFAULT_PIPELINE', 'errors.validation')
    if (archived && (await this.deps.store.countDealsInPipeline(workspaceId, pipelineId)))
      throw new HttpError(409, 'PIPELINE_IN_USE', 'errors.validation')
    const next: CrmPipeline = {
      ...pipeline,
      ...(name ? { name } : {}),
      ...(input.isDefault === true ? { isDefault: true, archivedAt: null } : {}),
      ...('archived' in input ? { archivedAt: archived ? (pipeline.archivedAt ?? at) : null } : {}),
      updatedAt: at,
    }
    const change = diff(snapshot(pipeline), snapshot(next))
    if (change.changed)
      await this.deps.store.updatePipeline(next, [
        this.event(
          workspaceId,
          actor,
          at,
          'updated',
          'pipeline',
          pipelineId,
          change.before,
          change.after,
        ),
      ])
    return { ...next, stages }
  }

  async createStage(workspaceId: string, pipelineId: string, input: Input, actor: CrmActor) {
    const { stages } = await this.pipelineWithStages(workspaceId, pipelineId)
    const problems: Record<string, string> = {}
    const parsed = this.parseStageInput(input, problems)
    if (!parsed.name) problems.name ??= 'REQUIRED'
    if (stages.length >= 30) problems.stages = 'LIMIT'
    if (Object.keys(problems).length) throw invalid(problems)
    const at = this.now().toISOString()
    const kind = parsed.kind ?? 'open'
    const stage: CrmStage = {
      id: newId(CRM_ID_PREFIX.stage),
      workspaceId,
      pipelineId,
      name: parsed.name!,
      position: stages.length,
      kind,
      probability: parsed.probability ?? null,
      forecastCategory: parsed.forecastCategory ?? defaultForecastCategory(kind),
      createdAt: at,
      updatedAt: at,
    }
    await this.deps.store.insertStage(stage, [
      this.event(workspaceId, actor, at, 'created', 'stage', stage.id, null, snapshot(stage)),
    ])
    return stage
  }

  /** Renames or reconfigures a stage; `position` moves it and renumbers its siblings. */
  async updateStage(
    workspaceId: string,
    pipelineId: string,
    stageId: string,
    input: Input,
    actor: CrmActor,
  ) {
    const { stages } = await this.pipelineWithStages(workspaceId, pipelineId)
    const current = stages.find((stage) => stage.id === stageId)
    if (!current) throw notFound()
    const problems: Record<string, string> = {}
    const parsed = this.parseStageInput(input, problems)
    if ('name' in input && !parsed.name) problems.name ??= 'REQUIRED'
    let position: number | undefined
    if ('position' in input) {
      if (
        Number.isInteger(input.position) &&
        (input.position as number) >= 0 &&
        (input.position as number) < stages.length
      )
        position = input.position as number
      else problems.position = 'INVALID'
    }
    if (Object.keys(problems).length) throw invalid(problems)
    const at = this.now().toISOString()
    const kind = parsed.kind ?? current.kind
    const updated: CrmStage = {
      ...current,
      ...(parsed.name ? { name: parsed.name } : {}),
      kind,
      ...(parsed.probability !== undefined ? { probability: parsed.probability } : {}),
      forecastCategory:
        parsed.forecastCategory ??
        (parsed.kind && parsed.kind !== current.kind
          ? defaultForecastCategory(kind)
          : current.forecastCategory),
      updatedAt: at,
    }
    const ordered = stages.filter((stage) => stage.id !== stageId)
    ordered.splice(position ?? current.position, 0, updated)
    const next = ordered.map((stage, index) =>
      stage.id === stageId || stage.position !== index
        ? { ...stage, position: index, updatedAt: at }
        : stage,
    )
    if (!next.some((stage) => stage.kind === 'open')) throw invalid({ kind: 'NO_OPEN_STAGE' })
    const changed = next.filter((stage) => {
      const before = stages.find((item) => item.id === stage.id)!
      return diff(snapshot(before), snapshot(stage)).changed
    })
    const finalStage = next.find((stage) => stage.id === stageId)!
    const change = diff(snapshot(current), snapshot(finalStage))
    if (changed.length)
      await this.deps.store.updateStages(
        changed,
        change.changed
          ? [
              this.event(
                workspaceId,
                actor,
                at,
                'updated',
                'stage',
                stageId,
                change.before,
                change.after,
              ),
            ]
          : [],
      )
    return finalStage
  }

  /** Only an empty stage can be removed; deals are moved first, never silently. */
  async deleteStage(workspaceId: string, pipelineId: string, stageId: string, actor: CrmActor) {
    const { stages } = await this.pipelineWithStages(workspaceId, pipelineId)
    const current = stages.find((stage) => stage.id === stageId)
    if (!current) throw notFound()
    if (await this.deps.store.countDealsInStage(workspaceId, stageId))
      throw new HttpError(409, 'STAGE_IN_USE', 'errors.validation')
    const rest = stages.filter((stage) => stage.id !== stageId)
    if (!rest.some((stage) => stage.kind === 'open'))
      throw new HttpError(409, 'NO_OPEN_STAGE', 'errors.validation')
    const at = this.now().toISOString()
    await this.deps.store.deleteStage(workspaceId, stageId, [
      this.event(workspaceId, actor, at, 'deleted', 'stage', stageId, snapshot(current), null),
    ])
    const renumbered = rest
      .map((stage, index) => ({ ...stage, position: index }))
      .filter((stage, index) => rest[index]!.position !== stage.position)
    if (renumbered.length) await this.deps.store.updateStages(renumbered, [])
  }

  // -------------------------------------------------------------------------------------------
  // Property definitions and tags

  async createProperty(workspaceId: string, input: Input, actor: CrmActor) {
    const problems: Record<string, string> = {}
    const objectType = typeof input.objectType === 'string' ? input.objectType : ''
    if (!/^(contact|company|deal|custom:[a-z][a-z0-9_]{0,63})$/.test(objectType))
      problems.objectType = 'INVALID'
    const key = typeof input.key === 'string' ? input.key : ''
    if (!CRM_PROPERTY_KEY.test(key)) problems.key = 'INVALID'
    const label = optionalText(input, 'label', 80, problems)
    if (!label) problems.label ??= 'REQUIRED'
    const type = input.type as CrmPropertyType
    if (!(CRM_PROPERTY_TYPES as readonly unknown[]).includes(type)) problems.type = 'INVALID'
    const options = this.parseOptions(input, type, problems)
    if ('required' in input && typeof input.required !== 'boolean') problems.required = 'INVALID'
    const existing = await this.deps.store.listProperties(workspaceId, objectType)
    if (existing.length >= 200) problems.properties = 'LIMIT'
    if (Object.keys(problems).length) throw invalid(problems)
    const at = this.now().toISOString()
    const definition: CrmPropertyDefinition = {
      id: newId(CRM_ID_PREFIX.property),
      workspaceId,
      objectType,
      key,
      label: label!,
      type,
      options: options ?? [],
      required: input.required === true,
      position: existing.length,
      archivedAt: null,
      createdAt: at,
      updatedAt: at,
    }
    const created = await this.deps.store.insertProperty(definition, [
      this.event(
        workspaceId,
        actor,
        at,
        'created',
        'property',
        definition.id,
        null,
        snapshot(definition),
      ),
    ])
    if (!created) throw new HttpError(409, 'PROPERTY_EXISTS', 'errors.validation', { key: 'TAKEN' })
    return definition
  }

  private parseOptions(input: Input, type: CrmPropertyType, problems: Record<string, string>) {
    const needs = type === 'enum' || type === 'multi_enum'
    if (!('options' in input)) {
      if (needs) problems.options = 'REQUIRED'
      return undefined
    }
    const raw = input.options
    if (!needs) {
      if (Array.isArray(raw) && raw.length === 0) return []
      problems.options = 'INVALID'
      return undefined
    }
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 100) {
      problems.options = 'INVALID'
      return undefined
    }
    const options: CrmPropertyOption[] = []
    for (const item of raw) {
      const option = item && typeof item === 'object' ? (item as Input) : {}
      const value = typeof option.value === 'string' ? option.value.trim() : ''
      const label = typeof option.label === 'string' ? option.label.trim() : ''
      if (!value || value.length > 64 || !label || label.length > 80) {
        problems.options = 'INVALID'
        return undefined
      }
      options.push({ value, label })
    }
    if (new Set(options.map((o) => o.value)).size !== options.length) problems.options = 'DUPLICATE'
    return options
  }

  async updateProperty(workspaceId: string, propertyId: string, input: Input, actor: CrmActor) {
    const current = (await this.deps.store.listProperties(workspaceId)).find(
      (item) => item.id === propertyId,
    )
    if (!current) throw notFound()
    const problems: Record<string, string> = {}
    if ('key' in input || 'type' in input || 'objectType' in input) problems.type = 'IMMUTABLE'
    const label = optionalText(input, 'label', 80, problems)
    if ('label' in input && !label) problems.label ??= 'REQUIRED'
    const options =
      'options' in input ? this.parseOptions(input, current.type, problems) : undefined
    if (options && current.options.some((o) => !options.some((n) => n.value === o.value)))
      problems.options = 'OPTION_REMOVED'
    if ('required' in input && typeof input.required !== 'boolean') problems.required = 'INVALID'
    if ('archived' in input && typeof input.archived !== 'boolean') problems.archived = 'INVALID'
    if (Object.keys(problems).length) throw invalid(problems)
    const at = this.now().toISOString()
    const next: CrmPropertyDefinition = {
      ...current,
      ...(label ? { label } : {}),
      ...(options ? { options } : {}),
      ...('required' in input ? { required: input.required === true } : {}),
      ...('archived' in input
        ? { archivedAt: input.archived === true ? (current.archivedAt ?? at) : null }
        : {}),
      updatedAt: at,
    }
    const change = diff(snapshot(current), snapshot(next))
    if (change.changed)
      await this.deps.store.updateProperty(next, [
        this.event(
          workspaceId,
          actor,
          at,
          'updated',
          'property',
          propertyId,
          change.before,
          change.after,
        ),
      ])
    return next
  }

  async createTag(workspaceId: string, input: Input, actor: CrmActor): Promise<CrmTag> {
    const problems: Record<string, string> = {}
    const name = optionalText(input, 'name', 40, problems)
    if (!name) problems.name ??= 'REQUIRED'
    const color = optionalText(input, 'color', 7, problems)
    if (color && !/^#[0-9a-f]{6}$/i.test(color)) problems.color = 'INVALID'
    if ((await this.deps.store.listTags(workspaceId)).length >= 500) problems.tags = 'LIMIT'
    if (Object.keys(problems).length) throw invalid(problems)
    const at = this.now().toISOString()
    const tag: CrmTag = {
      id: newId(CRM_ID_PREFIX.tag),
      workspaceId,
      name: name!,
      color: color ?? null,
      createdAt: at,
    }
    return this.deps.store.insertTag(tag, [
      this.event(workspaceId, actor, at, 'created', 'tag', tag.id, null, snapshot(tag)),
    ])
  }

  // -------------------------------------------------------------------------------------------
  // Records

  list(workspaceId: string, type: CrmObjectType, query: CrmListQuery): Promise<CrmPage<CrmRecord>> {
    return this.deps.store.listRecords(workspaceId, type, query)
  }

  async get(workspaceId: string, type: CrmObjectType, id: string): Promise<CrmRecordDetail> {
    const record = await this.deps.store.getRecord(workspaceId, type, id)
    if (!record) throw notFound()
    return {
      record,
      associations: await this.deps.store.listAssociations(workspaceId, { type, id }),
    }
  }

  /** Parses and checks every writable field of a record; unknown keys are rejected. */
  private async applyInput(
    workspaceId: string,
    current: CrmRecord,
    input: Input,
    creating: boolean,
  ): Promise<CrmRecord> {
    const problems: Record<string, string> = {}
    const allowed = new Set([
      'ownerUserId',
      'properties',
      'tagIds',
      ...(current.objectType === 'contact'
        ? ['firstName', 'lastName', 'email', 'phone', 'jobTitle', 'primaryCompanyId']
        : current.objectType === 'company'
          ? ['name', 'domain', 'industry', 'phone']
          : [
              'name',
              'pipelineId',
              'stageId',
              'amountMinor',
              'currency',
              'amountSource',
              'expectedCloseDate',
            ]),
    ])
    for (const key of Object.keys(input)) if (!allowed.has(key)) problems[key] = 'UNKNOWN'

    const next = structuredClone(current) as CrmRecord
    const set = <K extends string>(key: K, value: unknown) => {
      if (value !== undefined) (next as Record<string, unknown>)[key] = value
    }

    if ('ownerUserId' in input) {
      const owner = input.ownerUserId
      if (owner === null) next.ownerUserId = null
      else if (typeof owner === 'string' && (await this.deps.members(workspaceId)).includes(owner))
        next.ownerUserId = owner
      else problems.ownerUserId = 'NOT_A_MEMBER'
    }

    if (next.objectType === 'contact') {
      for (const key of ['firstName', 'lastName', 'jobTitle'] as const)
        set(key, optionalText(input, key, 120, problems))
      const email = optionalText(input, 'email', 254, problems)
      if (email && !isCrmEmail(email)) problems.email = 'INVALID'
      else set('email', email?.toLowerCase() ?? email)
      const phone = optionalText(input, 'phone', 32, problems)
      if (phone && !isCrmPhone(phone)) problems.phone = 'INVALID'
      else set('phone', phone)
      if ('primaryCompanyId' in input) {
        const companyId = input.primaryCompanyId
        if (companyId === null) next.primaryCompanyId = null
        else if (typeof companyId === 'string') {
          const company = await this.deps.store.getRecord(workspaceId, 'company', companyId)
          if (!company || company.deletedAt) problems.primaryCompanyId = 'NOT_FOUND'
          else next.primaryCompanyId = companyId
        } else problems.primaryCompanyId = 'INVALID'
      }
      if (!next.firstName && !next.lastName && !next.email && !next.phone)
        problems.name = 'REQUIRED'
    }

    if (next.objectType === 'company') {
      const name = optionalText(input, 'name', 200, problems)
      if ('name' in input && !name) problems.name ??= 'REQUIRED'
      set('name', name ?? undefined)
      if (!next.name) problems.name ??= 'REQUIRED'
      const domain = optionalText(input, 'domain', 253, problems)
      if (domain) {
        const normalized = normalizeCrmDomain(domain)
        if (!normalized) problems.domain = 'INVALID'
        else next.domain = normalized
      } else set('domain', domain)
      set('industry', optionalText(input, 'industry', 120, problems))
      const phone = optionalText(input, 'phone', 32, problems)
      if (phone && !isCrmPhone(phone)) problems.phone = 'INVALID'
      else set('phone', phone)
    }

    if (next.objectType === 'deal') {
      const name = optionalText(input, 'name', 200, problems)
      if ('name' in input && !name) problems.name ??= 'REQUIRED'
      set('name', name ?? undefined)
      if (!next.name) problems.name ??= 'REQUIRED'
      if ('amountMinor' in input) {
        const amount = input.amountMinor
        if (amount === null) next.amountMinor = null
        else if (Number.isSafeInteger(amount) && (amount as number) >= 0)
          next.amountMinor = amount as number
        else problems.amountMinor = 'INVALID'
      }
      if ('currency' in input) {
        if (typeof input.currency === 'string' && CRM_CURRENCY.test(input.currency))
          next.currency = input.currency
        else problems.currency = 'INVALID'
      }
      if ('amountSource' in input) {
        if ((CRM_AMOUNT_SOURCES as readonly unknown[]).includes(input.amountSource))
          next.amountSource = input.amountSource as CrmAmountSource
        else problems.amountSource = 'INVALID'
      }
      if ('expectedCloseDate' in input) {
        const date = input.expectedCloseDate
        if (date === null) next.expectedCloseDate = null
        else if (isCrmDate(date)) next.expectedCloseDate = date
        else problems.expectedCloseDate = 'INVALID'
      }
      if ('pipelineId' in input || 'stageId' in input || creating) {
        const pipelines = await this.listPipelines(workspaceId)
        const pipelineId =
          typeof input.pipelineId === 'string'
            ? input.pipelineId
            : 'stageId' in input && typeof input.stageId === 'string'
              ? (pipelines.find((p) => p.stages.some((s) => s.id === input.stageId))?.id ??
                next.pipelineId)
              : next.pipelineId || pipelines.find((p) => p.isDefault)?.id
        const pipeline = pipelines.find((p) => p.id === pipelineId)
        if (!pipeline || (pipeline.archivedAt && pipelineId !== (current as CrmDeal).pipelineId))
          problems.pipelineId = 'NOT_FOUND'
        else {
          const stageId =
            typeof input.stageId === 'string'
              ? input.stageId
              : pipelineId === (current as CrmDeal).pipelineId && (current as CrmDeal).stageId
                ? (current as CrmDeal).stageId
                : pipeline.stages.find((s) => s.kind === 'open')?.id
          const stage = pipeline.stages.find((s) => s.id === stageId)
          if (!stage) problems.stageId = 'STAGE_NOT_IN_PIPELINE'
          else {
            next.pipelineId = pipeline.id
            next.stageId = stage.id
          }
        }
      }
    }

    if ('tagIds' in input) {
      const ids = input.tagIds
      const known = new Set((await this.deps.store.listTags(workspaceId)).map((t) => t.id))
      if (
        !Array.isArray(ids) ||
        ids.length > 50 ||
        !ids.every((id) => typeof id === 'string' && known.has(id))
      )
        problems.tagIds = 'INVALID'
      else next.tagIds = [...new Set(ids as string[])].sort()
    }

    if ('properties' in input || creating) {
      const raw = input.properties ?? {}
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) problems.properties = 'INVALID'
      else {
        const patch = raw as Record<string, unknown>
        const definitions = await this.deps.store.listProperties(workspaceId, current.objectType)
        const propertyProblems = validateCrmProperties(definitions, patch, { creating })
        const members = Object.entries(patch).some(
          ([key, value]) =>
            typeof value === 'string' && definitions.find((d) => d.key === key)?.type === 'user',
        )
          ? await this.deps.members(workspaceId)
          : []
        for (const [key, value] of Object.entries(patch)) {
          const definition = definitions.find((d) => d.key === key)
          if (definition?.type === 'user' && typeof value === 'string' && !members.includes(value))
            propertyProblems[key] = 'INVALID'
        }
        for (const [key, problem] of Object.entries(propertyProblems))
          problems[`properties.${key}`] = problem
        const merged = { ...next.properties }
        for (const [key, value] of Object.entries(patch)) {
          if (value === null || value === '') delete merged[key]
          else merged[key] = value as CrmJsonValue
        }
        next.properties = merged
      }
    }

    if (Object.keys(problems).length) throw invalid(problems)
    return next
  }

  private blank(workspaceId: string, type: CrmObjectType, at: string, actor: CrmActor): CrmRecord {
    const base = {
      workspaceId,
      ownerUserId: actor.origin === 'user' ? actor.userId : null,
      properties: {},
      tagIds: [],
      version: 1,
      createdAt: at,
      updatedAt: at,
      createdBy: actor.userId,
      updatedBy: actor.userId,
      deletedAt: null,
    }
    if (type === 'contact')
      return {
        ...base,
        id: newId(CRM_ID_PREFIX.contact),
        objectType: 'contact',
        firstName: null,
        lastName: null,
        email: null,
        phone: null,
        jobTitle: null,
        primaryCompanyId: null,
      }
    if (type === 'company')
      return {
        ...base,
        id: newId(CRM_ID_PREFIX.company),
        objectType: 'company',
        name: '',
        domain: null,
        industry: null,
        phone: null,
      }
    return {
      ...base,
      id: newId(CRM_ID_PREFIX.deal),
      objectType: 'deal',
      name: '',
      pipelineId: '',
      stageId: '',
      amountMinor: null,
      currency: '',
      amountSource: 'manual',
      expectedCloseDate: null,
      stageChangedAt: at,
      closedAt: null,
    }
  }

  private async closeState(workspaceId: string, deal: CrmDeal, at: string): Promise<CrmDeal> {
    const stage = (await this.deps.store.listStages(workspaceId, deal.pipelineId)).find(
      (s) => s.id === deal.stageId,
    )
    return { ...deal, closedAt: stage && stage.kind !== 'open' ? (deal.closedAt ?? at) : null }
  }

  async create(
    workspaceId: string,
    type: CrmObjectType,
    input: Input,
    actor: CrmActor,
    idempotency?: CrmIdempotency,
  ): Promise<{ record: CrmRecord; created: boolean }> {
    const at = this.now().toISOString()
    let record = await this.applyInput(
      workspaceId,
      this.blank(workspaceId, type, at, actor),
      input,
      true,
    )
    if (record.objectType === 'deal') {
      if (!record.currency) record.currency = (await this.deps.workspace(workspaceId)).baseCurrency
      record = await this.closeState(workspaceId, record, at)
    }
    const result = await this.deps.store.insertRecord(
      record,
      [this.event(workspaceId, actor, at, 'created', type, record.id, null, snapshot(record))],
      idempotency,
    )
    return { record: result.record, created: result.kind === 'ok' }
  }

  async update(
    workspaceId: string,
    type: CrmObjectType,
    id: string,
    input: Input,
    expectedVersion: number,
    actor: CrmActor,
  ): Promise<CrmRecord> {
    const current = await this.deps.store.getRecord(workspaceId, type, id)
    if (!current || current.deletedAt) throw notFound()
    if (current.version !== expectedVersion) throw this.conflict(current)
    const at = this.now().toISOString()
    let next = await this.applyInput(workspaceId, current, input, false)
    const events: CrmAuditEvent[] = []
    if (next.objectType === 'deal' && current.objectType === 'deal') {
      if (next.stageId !== current.stageId) {
        next = await this.closeState(workspaceId, { ...next, stageChangedAt: at }, at)
        events.push(
          this.event(
            workspaceId,
            actor,
            at,
            'stage_changed',
            type,
            id,
            {
              pipelineId: current.pipelineId,
              stageId: current.stageId,
              closedAt: current.closedAt,
            },
            { pipelineId: next.pipelineId, stageId: next.stageId, closedAt: next.closedAt },
          ),
        )
      }
    }
    const stageKeys = new Set(['pipelineId', 'stageId', 'closedAt', 'stageChangedAt'])
    const before = snapshot(current)
    const after = snapshot(next)
    for (const key of stageKeys) {
      delete before[key]
      delete after[key]
    }
    const change = diff(before, after)
    if (change.changed)
      events.push(
        this.event(workspaceId, actor, at, 'updated', type, id, change.before, change.after),
      )
    if (!events.length) return current
    return this.write(
      { ...next, version: current.version + 1, updatedAt: at, updatedBy: actor.userId },
      current.version,
      events,
    )
  }

  /** Moves a deal to a stage of its pipeline (or another pipeline when given). */
  moveDealStage(
    workspaceId: string,
    dealId: string,
    target: { stageId: string; pipelineId?: string },
    expectedVersion: number,
    actor: CrmActor,
  ): Promise<CrmRecord> {
    return this.update(
      workspaceId,
      'deal',
      dealId,
      { stageId: target.stageId, ...(target.pipelineId ? { pipelineId: target.pipelineId } : {}) },
      expectedVersion,
      actor,
    )
  }

  async remove(
    workspaceId: string,
    type: CrmObjectType,
    id: string,
    expectedVersion: number | null,
    actor: CrmActor,
  ) {
    const current = await this.deps.store.getRecord(workspaceId, type, id)
    if (!current || current.deletedAt) throw notFound()
    if (expectedVersion !== null && current.version !== expectedVersion)
      throw this.conflict(current)
    const at = this.now().toISOString()
    return this.write(
      {
        ...current,
        deletedAt: at,
        version: current.version + 1,
        updatedAt: at,
        updatedBy: actor.userId,
      },
      current.version,
      [
        this.event(
          workspaceId,
          actor,
          at,
          'deleted',
          type,
          id,
          { deletedAt: null },
          { deletedAt: at },
        ),
      ],
    )
  }

  async restore(workspaceId: string, type: CrmObjectType, id: string, actor: CrmActor) {
    const current = await this.deps.store.getRecord(workspaceId, type, id)
    if (!current || !current.deletedAt) throw notFound()
    const at = this.now().toISOString()
    let next: CrmRecord = {
      ...current,
      deletedAt: null,
      version: current.version + 1,
      updatedAt: at,
      updatedBy: actor.userId,
    }
    // A restored contact whose company is gone keeps no dangling primary company.
    if (next.objectType === 'contact' && next.primaryCompanyId) {
      const company = await this.deps.store.getRecord(workspaceId, 'company', next.primaryCompanyId)
      if (!company || company.deletedAt) next = { ...next, primaryCompanyId: null }
    }
    return this.write(next, current.version, [
      this.event(
        workspaceId,
        actor,
        at,
        'restored',
        type,
        id,
        { deletedAt: current.deletedAt },
        { deletedAt: null },
      ),
    ])
  }

  private conflict(current: CrmRecord) {
    return new HttpError(409, 'VERSION_CONFLICT', 'errors.conflict', {
      version: String(current.version),
    })
  }

  private async write(next: CrmRecord, expectedVersion: number, events: CrmAuditEvent[]) {
    const result = await this.deps.store.updateRecord(next, expectedVersion, events)
    if (result.kind === 'missing') throw notFound()
    if (result.kind === 'conflict') throw this.conflict(result.current)
    return result.record
  }

  // Typed entry points for other modules (automation actions, lead acceptance, line items).
  createContact(workspaceId: string, input: Input, actor: CrmActor, idempotency?: CrmIdempotency) {
    return this.create(workspaceId, 'contact', input, actor, idempotency) as Promise<{
      record: CrmContact
      created: boolean
    }>
  }
  createCompany(workspaceId: string, input: Input, actor: CrmActor, idempotency?: CrmIdempotency) {
    return this.create(workspaceId, 'company', input, actor, idempotency) as Promise<{
      record: CrmCompany
      created: boolean
    }>
  }
  createDeal(workspaceId: string, input: Input, actor: CrmActor, idempotency?: CrmIdempotency) {
    return this.create(workspaceId, 'deal', input, actor, idempotency) as Promise<{
      record: CrmDeal
      created: boolean
    }>
  }
  updateContact(workspaceId: string, id: string, input: Input, version: number, actor: CrmActor) {
    return this.update(workspaceId, 'contact', id, input, version, actor) as Promise<CrmContact>
  }
  updateCompany(workspaceId: string, id: string, input: Input, version: number, actor: CrmActor) {
    return this.update(workspaceId, 'company', id, input, version, actor) as Promise<CrmCompany>
  }
  updateDeal(workspaceId: string, id: string, input: Input, version: number, actor: CrmActor) {
    return this.update(workspaceId, 'deal', id, input, version, actor) as Promise<CrmDeal>
  }

  // -------------------------------------------------------------------------------------------
  // Associations

  async associate(
    workspaceId: string,
    from: { type: CrmObjectType; id: string },
    to: { type: CrmObjectType; id: string },
    label: string | null,
    actor: CrmActor,
  ) {
    if (from.type === to.type && from.id === to.id) throw invalid({ to: 'SELF' })
    for (const [field, ref] of [
      ['from', from],
      ['to', to],
    ] as const) {
      const record = await this.deps.store.getRecord(workspaceId, ref.type, ref.id)
      if (!record || record.deletedAt) throw invalid({ [field]: 'NOT_FOUND' })
    }
    if (label !== null && (label.length > 80 || !label.trim())) throw invalid({ label: 'INVALID' })
    const at = this.now().toISOString()
    const association: CrmAssociation = {
      id: newId(CRM_ID_PREFIX.association),
      workspaceId,
      fromType: from.type,
      fromId: from.id,
      toType: to.type,
      toId: to.id,
      label: label?.trim() ?? null,
      createdAt: at,
      createdBy: actor.userId,
      deletedAt: null,
    }
    const after = {
      associationId: association.id,
      toType: to.type,
      toId: to.id,
      label: association.label,
    }
    return this.deps.store.insertAssociation(association, [
      this.event(workspaceId, actor, at, 'associated', from.type, from.id, null, after),
      this.event(workspaceId, actor, at, 'associated', to.type, to.id, null, {
        ...after,
        toType: from.type,
        toId: from.id,
      }),
    ])
  }

  async dissociate(workspaceId: string, associationId: string, actor: CrmActor) {
    const association = await this.deps.store.getAssociation(workspaceId, associationId)
    if (!association || association.deletedAt) throw notFound()
    const at = this.now().toISOString()
    const before = (otherType: string, otherId: string) => ({
      associationId,
      toType: otherType,
      toId: otherId,
      label: association.label,
    })
    const removed = await this.deps.store.deleteAssociation(workspaceId, associationId, at, [
      this.event(
        workspaceId,
        actor,
        at,
        'dissociated',
        association.fromType,
        association.fromId,
        before(association.toType, association.toId),
        null,
      ),
      this.event(
        workspaceId,
        actor,
        at,
        'dissociated',
        association.toType,
        association.toId,
        before(association.fromType, association.fromId),
        null,
      ),
    ])
    if (!removed) throw notFound()
  }
}
