import { randomUUID } from 'node:crypto'
import {
  PlatformRuleError,
  assertBotExecutable,
  assertApiName,
  assertAssociationKind,
  assertExtensionConfig,
  assertExtensionKey,
  assertLabel,
  assertPropertyKey,
  assertSlug,
  coercePropertyValue,
  isPlatformPermission,
  PROPERTY_TYPES,
  publicContentOf,
  readPropertyValue,
  type AutomationBot,
  type BotStep,
  type ContentEntry,
  type CustomObjectAssociation,
  type CustomObjectDefinition,
  type CustomObjectProperty,
  type CustomObjectRecord,
  type CustomObjectValue,
  type DatasetExport,
  type DatasetSource,
  type IdpConfig,
  type PermissionSet,
  type PlatformPermission,
  type PropertyType,
  type SavedDataset,
  type SsoAssertion,
  type WorkspaceExtension,
} from '@aera/domain'
import type { AuditAction, AuditEntry } from '@aera/domain'

type StoredRecord = {
  id: string
  definitionId: string
  createdAt: string
  updatedAt: string
  stored: Map<string, ReturnType<typeof coercePropertyValue>>
}

export type PlatformState = {
  definitions: Map<string, CustomObjectDefinition>
  properties: Map<string, CustomObjectProperty>
  records: Map<string, StoredRecord>
  associations: Map<string, CustomObjectAssociation>
  permissionSets: Map<string, PermissionSet>
  idp: IdpConfig | undefined
  assertions: Map<string, SsoAssertion>
  extensions: Map<string, WorkspaceExtension>
  datasets: Map<string, SavedDataset>
  exports: Map<string, DatasetExport>
  bots: Map<string, AutomationBot>
  outbox: Array<{
    id: string
    botId: string
    delivered: false
    summary: string
    createdAt: string
    actorId: string
  }>
  content: Map<string, ContentEntry>
}

export function emptyPlatformState(): PlatformState {
  return {
    definitions: new Map(),
    properties: new Map(),
    records: new Map(),
    associations: new Map(),
    permissionSets: new Map(),
    idp: undefined,
    assertions: new Map(),
    extensions: new Map(),
    datasets: new Map(),
    exports: new Map(),
    bots: new Map(),
    outbox: [],
    content: new Map(),
  }
}

type AuditWrite = (entry: Omit<AuditEntry, 'workspaceId'>) => void

const clone = <T>(value: T): T => structuredClone(value)

function audit(
  write: AuditWrite,
  action: AuditAction,
  actorId: string,
  targetType: string,
  targetId: string,
  at: string,
  details: Record<string, string | number | boolean | null>,
) {
  write({ id: `audit_${randomUUID()}`, actorId, action, targetType, targetId, at, details })
}

function publicRecord(
  record: StoredRecord,
  properties: Map<string, CustomObjectProperty>,
): CustomObjectRecord {
  const values: Record<string, CustomObjectValue> = {}
  for (const property of properties.values()) {
    if (property.definitionId !== record.definitionId) continue
    const stored = record.stored.get(property.id)
    values[property.key] = stored ? readPropertyValue(property.valueType, stored) : null
  }
  return {
    id: record.id,
    definitionId: record.definitionId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    values,
  }
}

export function platformMemoryMethods(
  state: PlatformState,
  workspaceId: string,
  workspaces: Map<string, { platform: PlatformState }>,
  write: AuditWrite,
) {
  const propertiesOf = (definitionId: string) =>
    [...state.properties.values()].filter((property) => property.definitionId === definitionId)

  return {
    async listCustomDefinitions(): Promise<CustomObjectDefinition[]> {
      return [...state.definitions.values()].map(clone)
    },
    async createCustomDefinition(input: {
      id: string
      apiName: string
      label: string
      at: string
      actorId: string
    }) {
      const apiName = assertApiName(input.apiName)
      const label = assertLabel(input.label)
      if ([...state.definitions.values()].some((item) => item.apiName === apiName)) {
        throw new PlatformRuleError('DEFINITION_EXISTS')
      }
      const definition: CustomObjectDefinition = {
        id: input.id,
        apiName,
        label,
        createdAt: input.at,
        updatedAt: input.at,
      }
      state.definitions.set(definition.id, definition)
      audit(
        write,
        'platform_object_changed',
        input.actorId,
        'custom_object_definition',
        definition.id,
        input.at,
        {
          apiName,
        },
      )
      return clone(definition)
    },
    async addCustomProperty(input: {
      id: string
      definitionId: string
      key: string
      label: string
      valueType: PropertyType
      required: boolean
      at: string
      actorId: string
    }) {
      if (!state.definitions.has(input.definitionId))
        throw new PlatformRuleError('DEFINITION_NOT_FOUND')
      if (!(PROPERTY_TYPES as readonly string[]).includes(input.valueType)) {
        throw new PlatformRuleError('VALIDATION_FAILED')
      }
      const key = assertPropertyKey(input.key)
      if (propertiesOf(input.definitionId).some((property) => property.key === key)) {
        throw new PlatformRuleError('PROPERTY_EXISTS')
      }
      const property: CustomObjectProperty = {
        id: input.id,
        definitionId: input.definitionId,
        key,
        label: assertLabel(input.label),
        valueType: input.valueType,
        required: input.required,
        createdAt: input.at,
      }
      state.properties.set(property.id, property)
      audit(
        write,
        'platform_object_changed',
        input.actorId,
        'custom_object_property',
        property.id,
        input.at,
        {
          key,
        },
      )
      return clone(property)
    },
    async listCustomProperties(definitionId: string) {
      return propertiesOf(definitionId).map(clone)
    },
    async createCustomRecord(input: {
      id: string
      definitionId: string
      values: Record<string, unknown>
      at: string
      actorId: string
    }) {
      if (!state.definitions.has(input.definitionId))
        throw new PlatformRuleError('DEFINITION_NOT_FOUND')
      const properties = propertiesOf(input.definitionId)
      const stored = new Map<string, ReturnType<typeof coercePropertyValue>>()
      for (const property of properties) {
        const present = Object.prototype.hasOwnProperty.call(input.values, property.key)
        if (!present || input.values[property.key] === undefined) {
          if (property.required) throw new PlatformRuleError('REQUIRED_PROPERTY')
          continue
        }
        stored.set(property.id, coercePropertyValue(property.valueType, input.values[property.key]))
      }
      for (const key of Object.keys(input.values)) {
        if (!properties.some((property) => property.key === key))
          throw new PlatformRuleError('UNKNOWN_PROPERTY')
      }
      const record = {
        id: input.id,
        definitionId: input.definitionId,
        createdAt: input.at,
        updatedAt: input.at,
        stored,
      }
      state.records.set(record.id, record)
      audit(
        write,
        'platform_object_changed',
        input.actorId,
        'custom_object_record',
        record.id,
        input.at,
        {
          definitionId: input.definitionId,
        },
      )
      return publicRecord(record, state.properties)
    },
    async listCustomRecords(query: {
      definitionId: string
      limit: number
      cursor: string | null
      filterProperty: string | null
      filterEquals: string | null
    }) {
      const properties = propertiesOf(query.definitionId)
      let records = [...state.records.values()]
        .filter((record) => record.definitionId === query.definitionId)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      if (query.cursor) records = records.filter((record) => record.id > query.cursor!)
      if (query.filterProperty) {
        const property = properties.find((item) => item.key === query.filterProperty)
        records = records.filter((record) => {
          if (!property) return false
          const stored = record.stored.get(property.id)
          const value = stored ? readPropertyValue(property.valueType, stored) : null
          return String(value) === query.filterEquals
        })
      }
      const page = records.slice(0, query.limit)
      const next = records[query.limit]
      return {
        records: page.map((record) => publicRecord(record, state.properties)),
        nextCursor: next ? page[page.length - 1]!.id : null,
      }
    },
    async associateCustomRecords(input: {
      id: string
      fromRecordId: string
      toRecordId: string
      kind: string
      at: string
      actorId: string
    }) {
      if (!state.records.has(input.fromRecordId) || !state.records.has(input.toRecordId)) {
        throw new PlatformRuleError('RECORD_NOT_FOUND')
      }
      const kind = assertAssociationKind(input.kind)
      const association: CustomObjectAssociation = {
        id: input.id,
        fromRecordId: input.fromRecordId,
        toRecordId: input.toRecordId,
        kind,
        createdAt: input.at,
      }
      state.associations.set(association.id, association)
      audit(
        write,
        'platform_object_changed',
        input.actorId,
        'custom_object_association',
        association.id,
        input.at,
        {
          kind,
        },
      )
      return clone(association)
    },
    async createPermissionSet(input: {
      id: string
      name: string
      permissions: string[]
      at: string
      actorId: string
    }) {
      const name = assertLabel(input.name)
      if ([...state.permissionSets.values()].some((set) => set.name === name)) {
        throw new PlatformRuleError('PERMISSION_SET_EXISTS')
      }
      const permissions: PlatformPermission[] = []
      for (const permission of input.permissions) {
        if (!isPlatformPermission(permission)) throw new PlatformRuleError('VALIDATION_FAILED')
        if (!permissions.includes(permission)) permissions.push(permission)
      }
      if (permissions.length === 0) throw new PlatformRuleError('VALIDATION_FAILED')
      const set: PermissionSet = {
        id: input.id,
        name,
        permissions,
        memberIds: [],
        createdAt: input.at,
      }
      state.permissionSets.set(set.id, set)
      audit(
        write,
        'platform_permission_set_changed',
        input.actorId,
        'permission_set',
        set.id,
        input.at,
        {
          name,
        },
      )
      return clone(set)
    },
    async assignPermissionSet(input: {
      setId: string
      userId: string
      at: string
      actorId: string
    }) {
      const set = state.permissionSets.get(input.setId)
      if (!set) throw new PlatformRuleError('PERMISSION_SET_NOT_FOUND')
      if (!set.memberIds.includes(input.userId)) set.memberIds.push(input.userId)
      audit(
        write,
        'platform_permission_set_changed',
        input.actorId,
        'permission_set_member',
        input.setId,
        input.at,
        {
          userId: input.userId,
        },
      )
    },
    async listPermissionSets() {
      return [...state.permissionSets.values()].map(clone)
    },
    async platformGrantsFor(userId: string) {
      const granted = new Set<PlatformPermission>()
      for (const set of state.permissionSets.values()) {
        if (!set.memberIds.includes(userId)) continue
        for (const permission of set.permissions) granted.add(permission)
      }
      return [...granted]
    },
    async saveIdpConfig(input: {
      id: string
      issuer: string
      audience: string
      publicKeyPem: string
      at: string
      actorId: string
    }) {
      const config: IdpConfig = {
        id: state.idp?.id ?? input.id,
        issuer: assertLabel(input.issuer),
        audience: assertLabel(input.audience),
        publicKeyPem: input.publicKeyPem,
        createdAt: state.idp?.createdAt ?? input.at,
        updatedAt: input.at,
      }
      state.idp = config
      audit(write, 'platform_sso_changed', input.actorId, 'enterprise_idp', config.id, input.at, {
        issuer: config.issuer,
      })
      return clone(config)
    },
    async getIdpConfig() {
      return state.idp ? clone(state.idp) : null
    },
    async insertVerifiedAssertion(input: {
      id: string
      assertionId: string
      subject: string
      verifiedAt: string
      expiresAt: string
      actorId: string
    }) {
      if ([...state.assertions.values()].some((item) => item.assertionId === input.assertionId)) {
        throw new PlatformRuleError('ASSERTION_REPLAY')
      }
      const assertion: SsoAssertion = {
        id: input.id,
        assertionId: input.assertionId,
        subject: input.subject,
        verifiedAt: input.verifiedAt,
        expiresAt: input.expiresAt,
        consumedAt: null,
      }
      state.assertions.set(assertion.id, assertion)
      audit(
        write,
        'platform_assertion_verified',
        input.actorId,
        'sso_assertion',
        assertion.id,
        input.verifiedAt,
        {
          subject: assertion.subject,
        },
      )
      return clone(assertion)
    },
    async getAssertion(id: string) {
      const assertion = state.assertions.get(id)
      return assertion ? clone(assertion) : null
    },
    async latestAssertionFor(subject: string) {
      const matches = [...state.assertions.values()].filter((item) => item.subject === subject)
      matches.sort((a, b) => b.verifiedAt.localeCompare(a.verifiedAt))
      return matches[0] ? clone(matches[0]) : null
    },
    async consumeAssertion(id: string, at: string, actorId: string) {
      const assertion = state.assertions.get(id)
      if (!assertion || assertion.consumedAt || Date.parse(assertion.expiresAt) <= Date.parse(at))
        return null
      assertion.consumedAt = at
      audit(write, 'platform_sso_changed', actorId, 'sso_assertion', id, at, { consumed: true })
      return clone(assertion)
    },
    async installExtension(input: {
      id: string
      key: string
      config: Record<string, string>
      at: string
      actorId: string
    }) {
      const key = assertExtensionKey(input.key)
      if (
        [...state.extensions.values()].some(
          (item) => item.key === key && item.status === 'installed',
        )
      ) {
        throw new PlatformRuleError('EXTENSION_INSTALLED')
      }
      const extension: WorkspaceExtension = {
        id: input.id,
        key,
        status: 'installed',
        config: assertExtensionConfig(input.config),
        installedAt: input.at,
        revokedAt: null,
        installedBy: input.actorId,
      }
      state.extensions.set(extension.id, extension)
      audit(
        write,
        'platform_extension_changed',
        input.actorId,
        'workspace_extension',
        extension.id,
        input.at,
        {
          key,
          status: 'installed',
        },
      )
      return clone(extension)
    },
    async listExtensions() {
      return [...state.extensions.values()].map(clone)
    },
    async revokeExtension(input: { id: string; confirm: boolean; at: string; actorId: string }) {
      if (input.confirm !== true) throw new PlatformRuleError('CONFIRMATION_REQUIRED')
      const extension = state.extensions.get(input.id)
      if (!extension || extension.status !== 'installed')
        throw new PlatformRuleError('EXTENSION_NOT_FOUND')
      extension.status = 'revoked'
      extension.revokedAt = input.at
      audit(
        write,
        'platform_extension_changed',
        input.actorId,
        'workspace_extension',
        extension.id,
        input.at,
        {
          key: extension.key,
          status: 'revoked',
        },
      )
      return clone(extension)
    },
    async saveDataset(input: {
      id: string
      name: string
      source: DatasetSource
      at: string
      actorId: string
    }) {
      if (
        input.source.kind === 'custom_object' &&
        !state.definitions.has(input.source.definitionId)
      ) {
        throw new PlatformRuleError('DEFINITION_NOT_FOUND')
      }
      const dataset: SavedDataset = {
        id: input.id,
        name: assertLabel(input.name),
        source: clone(input.source),
        createdAt: input.at,
      }
      state.datasets.set(dataset.id, dataset)
      return clone(dataset)
    },
    async listDatasets() {
      return [...state.datasets.values()].map(clone)
    },
    async getDataset(id: string) {
      const dataset = state.datasets.get(id)
      return dataset ? clone(dataset) : null
    },
    async putDatasetExport(input: {
      id: string
      datasetId: string
      body: string
      freshnessAt: string | null
      at: string
      actorId: string
    }) {
      if (!state.datasets.has(input.datasetId)) throw new PlatformRuleError('DATASET_NOT_FOUND')
      const file: DatasetExport = {
        id: input.id,
        datasetId: input.datasetId,
        body: input.body,
        freshnessAt: input.freshnessAt,
        createdAt: input.at,
        createdBy: input.actorId,
      }
      state.exports.set(file.id, file)
      audit(
        write,
        'platform_dataset_exported',
        input.actorId,
        'dataset_export',
        file.id,
        input.at,
        {
          datasetId: input.datasetId,
        },
      )
      return clone(file)
    },
    async getDatasetExport(id: string) {
      const file = state.exports.get(id)
      return file ? clone(file) : null
    },
    async saveBot(input: {
      id: string
      name: string
      steps: BotStep[]
      at: string
      actorId: string
    }) {
      const bot: AutomationBot = {
        id: input.id,
        name: assertLabel(input.name),
        steps: clone(input.steps),
        createdAt: state.bots.get(input.id)?.createdAt ?? input.at,
        updatedAt: input.at,
      }
      state.bots.set(bot.id, bot)
      return clone(bot)
    },
    async listBots() {
      return [...state.bots.values()].map(clone)
    },
    async getBot(id: string) {
      const bot = state.bots.get(id)
      return bot ? clone(bot) : null
    },
    async recordAutomationExecution(input: {
      id: string
      botId: string
      at: string
      actorId: string
    }) {
      const bot = state.bots.get(input.botId)
      if (!bot) throw new PlatformRuleError('BOT_NOT_FOUND')
      assertBotExecutable(bot.steps)
      const updates: Array<{
        record: StoredRecord
        propertyId: string
        value: ReturnType<typeof coercePropertyValue>
      }> = []
      for (const step of bot.steps) {
        if (step.kind !== 'field_write') continue
        const record = state.records.get(step.recordId)
        const property = [...state.properties.values()].find(
          (item) => item.definitionId === record?.definitionId && item.key === step.propertyKey,
        )
        if (!record || !property || property.valueType !== 'string')
          throw new PlatformRuleError('RECORD_NOT_FOUND')
        updates.push({
          record,
          propertyId: property.id,
          value: coercePropertyValue('string', step.value),
        })
      }
      // Resolve every target before applying any change, matching SQL transaction rollback.
      for (const update of updates) {
        update.record.stored.set(update.propertyId, update.value)
        update.record.updatedAt = input.at
      }
      const summary = bot.steps.map((step) => step.kind).join(',')
      state.outbox.push({
        id: input.id,
        botId: bot.id,
        delivered: false,
        summary,
        createdAt: input.at,
        actorId: input.actorId,
      })
      audit(
        write,
        'platform_automation_executed',
        input.actorId,
        'automation_bot',
        bot.id,
        input.at,
        {
          delivered: false,
        },
      )
    },
    async listAutomationOutbox(botId: string) {
      return state.outbox.filter((item) => item.botId === botId).map(clone)
    },
    async saveContent(input: {
      id: string
      kind: 'page' | 'post'
      slug: string
      title: string
      body: string
      seoTitle: string | null
      seoDescription: string | null
      at: string
      actorId: string
    }) {
      const slug = assertSlug(input.slug)
      if ([...state.content.values()].some((item) => item.slug === slug && item.id !== input.id)) {
        throw new PlatformRuleError('CONTENT_SLUG_TAKEN')
      }
      const existing = state.content.get(input.id)
      const entry: ContentEntry = {
        id: input.id,
        kind: input.kind,
        slug,
        title: assertLabel(input.title),
        body: input.body,
        seoTitle: input.seoTitle,
        seoDescription: input.seoDescription,
        publishState: existing?.publishState ?? 'draft',
        publishedAt: existing?.publishedAt ?? null,
        updatedAt: input.at,
      }
      if (entry.body.length > 8000) throw new PlatformRuleError('VALIDATION_FAILED')
      state.content.set(entry.id, entry)
      audit(write, 'platform_content_changed', input.actorId, 'content_entry', entry.id, input.at, {
        slug,
        publishState: entry.publishState,
      })
      return clone(entry)
    },
    async listContent() {
      return [...state.content.values()].map(clone)
    },
    async publishContent(input: { id: string; at: string; actorId: string }) {
      const entry = state.content.get(input.id)
      if (!entry) throw new PlatformRuleError('CONTENT_NOT_FOUND')
      for (const [id, workspace] of workspaces) {
        if (id === workspaceId) continue
        for (const other of workspace.platform.content.values()) {
          if (other.publishState === 'published' && other.slug === entry.slug) {
            throw new PlatformRuleError('CONTENT_SLUG_TAKEN')
          }
        }
      }
      entry.publishState = 'published'
      entry.publishedAt = input.at
      entry.updatedAt = input.at
      audit(write, 'platform_content_changed', input.actorId, 'content_entry', entry.id, input.at, {
        slug: entry.slug,
        publishState: 'published',
      })
      return clone(entry)
    },
    async getPublishedBySlug(slug: string) {
      const entry = [...state.content.values()].find((item) => item.slug === slug)
      return entry ? publicContentOf(entry) : null
    },
  }
}

export type PlatformRepository = ReturnType<typeof platformMemoryMethods>
