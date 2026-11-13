import {
  amoClientFor,
  amoOAuthClientId,
  parseAmoConfig,
  AMOCRM_CONNECTOR_KEY,
  type AmoClient,
  type AmoTransport,
} from '@aera/connector-amocrm'
import {
  createRestClient,
  parseRestConfig,
  REST_CONNECTOR_KEY,
  type EgressPolicy,
  type RestTransport,
} from '@aera/connector-rest'
import { isConnectorError, type CredentialStore, type OAuthClients } from '@aera/connector-sdk'
import type { Connection } from '@aera/domain'
import type { TrustedExternalWrite } from './external-write-executor'

/**
 * Provider side of reviewed CRM actions (Core #348, ADR-023). One gateway per connection: it
 * reads the current record, builds the exact allowlisted wire request, sends it once and reads
 * the result back. It never decides that an action is approved; the executor does.
 *
 * Only three actions exist, all reversible by the customer in their CRM: a task on a deal for a
 * responsible user, a change of the deal's responsible user, and a move of the deal to another
 * stage of its own pipeline. No deletes, no bulk, no sends.
 */

export const CRM_ACTION_KINDS = ['create_task', 'change_assignee', 'change_stage'] as const
export type CrmActionKind = (typeof CRM_ACTION_KINDS)[number]

export type CrmActionIntent =
  | {
      kind: 'create_task'
      dealId: string
      /** Plain text shown in the CRM; at most 256 characters, no template braces. */
      text: string
      /** ISO instant, normalised to UTC milliseconds. */
      dueAt: string
      responsibleUserId: string
    }
  | { kind: 'change_assignee'; dealId: string; responsibleUserId: string }
  /** Ids as the synced deal carries them: Bitrix24's first pipeline is `default`, stage ids
   * without the `C<n>:` prefix. Moves stay inside the deal's own pipeline. */
  | { kind: 'change_stage'; dealId: string; pipelineId: string; stageId: string }

export type DealSnapshot = {
  id: string
  responsibleUserId: string | null
  /** The deal's pipeline and stage in synced-record ids; null when the provider did not say. */
  pipelineId: string | null
  stageId: string | null
  version: string
}
export type UserCheck = 'active' | 'inactive' | 'not_found' | 'unverifiable'
/** A CRM employee as the provider names them; shown to the person choosing, never stored. */
export type CrmUser = { id: string; name: string | null }
/** One provider page is enough to choose a manager; larger teams type a name to narrow it. */
const MAX_USERS = 250
const userName = (...parts: unknown[]) => {
  const name = parts
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .map((part) => part.trim())
    .join(' ')
    .slice(0, 120)
  return name || null
}

/** What the provider answered, with safe codes only; never a body, token or customer text. */
export type ProviderAck = {
  outcome: 'succeeded' | 'failed' | 'unknown'
  httpStatus: number | null
  errorCode: string | null
  /** Provider id of a created record (a task), for read-back. */
  createdId: string | null
}

export type CrmGateway = {
  providerKey: string
  deal(id: string): Promise<DealSnapshot | null>
  user(id: string): Promise<UserCheck>
  /** Active CRM users to choose a responsible person from; null when the access cannot read them. */
  users(): Promise<CrmUser[] | null>
  /** The granted access allows CRM writes, as far as the provider lets AERA check it. */
  canWrite(): Promise<boolean>
  request(intent: CrmActionIntent): TrustedExternalWrite['request']
  send(request: TrustedExternalWrite['request']): Promise<ProviderAck>
  /** Re-reads the CRM after a write: true when the change is there, false when not, null unknown. */
  readback(intent: CrmActionIntent, ack: ProviderAck): Promise<boolean | null>
}

const ID = /^\d{1,20}$/
const safeId = (value: unknown): string | null => {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  return typeof text === 'string' && ID.test(text) ? text : null
}
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

/** A thrown connector error tells whether the provider may have applied the write. */
function ackFromError(error: unknown): ProviderAck {
  const code = isConnectorError(error) ? error.code : 'UNEXPECTED'
  // A 5xx, timeout, unreachable host or unreadable 2xx may already have applied the change.
  const outcome =
    code === 'PROVIDER_UNAVAILABLE' || code === 'PROVIDER_SCHEMA_CHANGED' || code === 'UNEXPECTED'
      ? 'unknown'
      : 'failed'
  return { outcome, httpStatus: null, errorCode: code, createdId: null }
}

function ackFromStatus(status: number): ProviderAck {
  if (status === 401 || status === 403)
    return {
      outcome: 'failed',
      httpStatus: status,
      errorCode: status === 401 ? 'AUTH_REVOKED' : 'AUTH_SCOPE_MISSING',
      createdId: null,
    }
  if (status === 429)
    return { outcome: 'failed', httpStatus: status, errorCode: 'RATE_LIMITED', createdId: null }
  if (status >= 400 && status < 500)
    return {
      outcome: 'failed',
      httpStatus: status,
      errorCode: 'VALIDATION_FAILED',
      createdId: null,
    }
  return {
    outcome: 'unknown',
    httpStatus: status,
    errorCode: 'PROVIDER_UNAVAILABLE',
    createdId: null,
  }
}

export type GatewayDeps = {
  credentials: () => Promise<Readonly<Record<string, string>>>
  credentialStore: CredentialStore
  oauthKey: string
  now: () => Date
  restEgress: EgressPolicy
  restTransport?: RestTransport | undefined
  amoTransport?: AmoTransport | undefined
  oauthClients?: OAuthClients | undefined
}

/** The catalog id the store checks proposals against: the REST template or the connector key. */
export function crmProviderKey(connection: Connection): string | null {
  if (connection.providerKey === REST_CONNECTOR_KEY) {
    const template = connection.config?.['template']
    return typeof template === 'string' ? template : null
  }
  return connection.providerKey
}

export function crmGatewayFor(connection: Connection, deps: GatewayDeps): CrmGateway | null {
  const provider = crmProviderKey(connection)
  if (provider === 'bitrix24' && connection.providerKey === REST_CONNECTOR_KEY)
    return bitrixGateway(connection, deps)
  if (provider === AMOCRM_CONNECTOR_KEY) return amoGateway(connection, deps)
  return null
}

// ---------------------------------------------------------------------------------------------
// Bitrix24: REST methods through the stored REST source (webhook path secret or OAuth `auth`).
// apidocs.bitrix24.ru: crm.deal.get / crm.deal.update, crm.activity.todo.add / crm.activity.get,
// user.get, scope. Deals are owner type 2.

const BITRIX_PATHS = new Set([
  '/crm.deal.get.json',
  '/crm.deal.update.json',
  '/crm.activity.todo.add.json',
  '/crm.activity.get.json',
  '/user.get.json',
  '/scope.json',
])

/** One allowlisted Bitrix24 REST call through the stored source and its credentials. */
export function bitrixCaller(
  connection: Connection,
  deps: GatewayDeps,
  allowed: ReadonlySet<string> = BITRIX_PATHS,
) {
  const stored = connection.config ?? {}
  return async function call(path: string, query: Record<string, string>, body?: unknown) {
    if (!allowed.has(path)) throw new Error('Bitrix24 method is not allowlisted')
    const parsed = parseRestConfig({
      ...stored,
      resources: [
        {
          key: 'crm_action',
          entityType: 'opportunity',
          path,
          query,
          responseRoot: 'result',
          idPath: 'ID',
          pagination: { kind: 'none' },
          timeoutMs: 20_000,
          ...(body !== undefined ? { method: 'POST', body } : {}),
        },
      ],
    })
    if (!parsed.ok) throw new Error('Stored Bitrix24 source cannot build the request')
    const client = createRestClient({
      config: parsed.value,
      policy: deps.restEgress,
      ...(deps.restTransport ? { transport: deps.restTransport } : {}),
      ...(deps.oauthClients ? { oauthClients: deps.oauthClients } : {}),
    })
    return client.request(
      parsed.value.resources[0]!,
      await deps.credentials(),
      null,
      undefined,
      deps.now(),
      { key: deps.oauthKey, store: deps.credentialStore },
    )
  }
}

function bitrixGateway(connection: Connection, deps: GatewayDeps): CrmGateway | null {
  const call = bitrixCaller(connection, deps)
  const result = (body: unknown) => record(body)?.['result']

  return {
    providerKey: 'bitrix24',
    async deal(id) {
      try {
        const deal = record(result((await call('/crm.deal.get.json', { id })).body))
        const dealId = safeId(deal?.['ID'])
        const version = deal?.['DATE_MODIFY']
        if (!deal || dealId !== id || typeof version !== 'string' || !version) return null
        const category = safeId(deal['CATEGORY_ID'])
        const pipelineId = category === null ? null : category === '0' ? 'default' : category
        const rawStage = typeof deal['STAGE_ID'] === 'string' ? deal['STAGE_ID'] : null
        const prefix = pipelineId && pipelineId !== 'default' ? `C${pipelineId}:` : null
        const stageId =
          rawStage && prefix && rawStage.startsWith(prefix)
            ? rawStage.slice(prefix.length)
            : rawStage
        return {
          id,
          responsibleUserId: safeId(deal['ASSIGNED_BY_ID']),
          pipelineId,
          stageId,
          version,
        }
      } catch (error) {
        if (
          isConnectorError(error) &&
          (error.code === 'VALIDATION_FAILED' || error.code === 'RESOURCE_UNAVAILABLE')
        )
          return null
        throw error
      }
    },
    async user(id) {
      try {
        const users = result((await call('/user.get.json', { ID: id })).body)
        if (!Array.isArray(users)) return 'unverifiable'
        const user = record(users.find((u) => safeId(record(u)?.['ID']) === id))
        if (!user) return 'not_found'
        return user['ACTIVE'] === false || user['ACTIVE'] === 'N' ? 'inactive' : 'active'
      } catch {
        // A webhook with only the CRM scope may not read users; Bitrix24 checks the id itself.
        return 'unverifiable'
      }
    },
    async users() {
      try {
        const list = result((await call('/user.get.json', { ACTIVE: 'true' })).body)
        if (!Array.isArray(list)) return null
        return list.slice(0, MAX_USERS).flatMap((raw) => {
          const user = record(raw)
          const id = safeId(user?.['ID'])
          if (!user || !id || user['ACTIVE'] === false || user['ACTIVE'] === 'N') return []
          return [{ id, name: userName(user['NAME'], user['LAST_NAME']) }]
        })
      } catch {
        return null
      }
    },
    async canWrite() {
      try {
        const scopes = result((await call('/scope.json', {})).body)
        return Array.isArray(scopes) && scopes.includes('crm')
      } catch {
        return false
      }
    },
    request(intent) {
      if (intent.kind === 'change_stage')
        return {
          method: 'POST',
          path: '/crm.deal.update.json',
          body: {
            id: Number(intent.dealId),
            fields: {
              STAGE_ID:
                intent.pipelineId === 'default'
                  ? intent.stageId
                  : `C${intent.pipelineId}:${intent.stageId}`,
            },
          },
        }
      if (intent.kind === 'change_assignee')
        return {
          method: 'POST',
          path: '/crm.deal.update.json',
          body: {
            id: Number(intent.dealId),
            fields: { ASSIGNED_BY_ID: Number(intent.responsibleUserId) },
          },
        }
      return {
        method: 'POST',
        path: '/crm.activity.todo.add.json',
        body: {
          ownerTypeId: 2,
          ownerId: Number(intent.dealId),
          deadline: intent.dueAt,
          description: intent.text,
          responsibleId: Number(intent.responsibleUserId),
        },
      }
    },
    async send(request) {
      try {
        const response = await call(request.path, {}, request.body)
        const value = result(response.body)
        if (request.path === '/crm.deal.update.json')
          return value === true
            ? {
                outcome: 'succeeded',
                httpStatus: response.status,
                errorCode: null,
                createdId: null,
              }
            : {
                outcome: 'unknown',
                httpStatus: response.status,
                errorCode: 'PROVIDER_SCHEMA_CHANGED',
                createdId: null,
              }
        const createdId = safeId(record(value)?.['id']) ?? safeId(value)
        return createdId
          ? { outcome: 'succeeded', httpStatus: response.status, errorCode: null, createdId }
          : {
              outcome: 'unknown',
              httpStatus: response.status,
              errorCode: 'PROVIDER_SCHEMA_CHANGED',
              createdId: null,
            }
      } catch (error) {
        return ackFromError(error)
      }
    },
    async readback(intent, ack) {
      try {
        if (intent.kind === 'change_stage') {
          const deal = await this.deal(intent.dealId)
          return deal?.pipelineId === intent.pipelineId && deal.stageId === intent.stageId
        }
        if (intent.kind === 'change_assignee')
          return (await this.deal(intent.dealId))?.responsibleUserId === intent.responsibleUserId
        if (!ack.createdId) return null
        const activity = record(
          result((await call('/crm.activity.get.json', { id: ack.createdId })).body),
        )
        if (!activity) return false
        return (
          safeId(activity['OWNER_ID']) === intent.dealId &&
          safeId(activity['OWNER_TYPE_ID']) === '2'
        )
      } catch {
        return null
      }
    },
  }
}

// ---------------------------------------------------------------------------------------------
// amoCRM / Kommo: API v4 on the account's own host. Deals are `leads`.
// amocrm.ru/developers/content/crm_platform/leads-api, tasks-api, users-api.

/** A lazily built amoCRM client for the stored connection, or null when its config is broken. */
export function amoClientOf(
  connection: Connection,
  deps: GatewayDeps,
): (() => Promise<AmoClient>) | null {
  const config = parseAmoConfig(connection.config ?? {})
  if (!config.ok) return null
  let client: AmoClient | null = null
  return async () => {
    client ??= amoClientFor(
      {
        credentials: await deps.credentials(),
        now: deps.now,
        workspaceId: deps.oauthKey.split(':')[0] ?? '',
        connectionId: connection.id,
        credentialStore: deps.credentialStore,
      },
      config.value,
      deps.amoTransport,
      deps.oauthClients?.[amoOAuthClientId(connection.config ?? {})],
    )
    return client
  }
}

function amoGateway(connection: Connection, deps: GatewayDeps): CrmGateway | null {
  const amo = amoClientOf(connection, deps)
  if (!amo) return null
  const embeddedFirstId = (body: unknown, key: string) => {
    const list = record(record(body)?.['_embedded'])?.[key]
    return Array.isArray(list) ? safeId(record(list[0])?.['id']) : null
  }

  return {
    providerKey: AMOCRM_CONNECTOR_KEY,
    async deal(id) {
      try {
        const lead = record((await (await amo()).get(`leads/${id}`)).body)
        const updated = lead?.['updated_at']
        if (!lead || safeId(lead['id']) !== id || typeof updated !== 'number') return null
        return {
          id,
          responsibleUserId: safeId(lead['responsible_user_id']),
          pipelineId: safeId(lead['pipeline_id']),
          stageId: safeId(lead['status_id']),
          version: String(updated),
        }
      } catch (error) {
        if (isConnectorError(error) && error.code === 'VALIDATION_FAILED') return null
        throw error
      }
    },
    async user(id) {
      try {
        const user = record((await (await amo()).get(`users/${id}`)).body)
        if (!user || safeId(user['id']) !== id) return 'not_found'
        return record(user['rights'])?.['is_active'] === false ? 'inactive' : 'active'
      } catch (error) {
        if (isConnectorError(error) && error.code === 'VALIDATION_FAILED') return 'not_found'
        return 'unverifiable'
      }
    },
    async users() {
      try {
        const list = record(
          record((await (await amo()).get(`users?limit=${MAX_USERS}`)).body)?.['_embedded'],
        )?.['users']
        if (!Array.isArray(list)) return null
        return list.slice(0, MAX_USERS).flatMap((raw) => {
          const user = record(raw)
          const id = safeId(user?.['id'])
          if (!user || !id || record(user['rights'])?.['is_active'] === false) return []
          return [{ id, name: userName(user['name']) }]
        })
      } catch {
        return null
      }
    },
    // amoCRM grants an integration the account's whole API; there is no scope to read back.
    // The account must still answer, and a refused write is reported by the provider itself.
    async canWrite() {
      try {
        await (await amo()).get('account')
        return true
      } catch {
        return false
      }
    },
    request(intent) {
      if (intent.kind === 'change_stage')
        return {
          method: 'PATCH',
          path: `/api/v4/leads/${intent.dealId}`,
          body: { status_id: Number(intent.stageId), pipeline_id: Number(intent.pipelineId) },
        }
      if (intent.kind === 'change_assignee')
        return {
          method: 'PATCH',
          path: `/api/v4/leads/${intent.dealId}`,
          body: { responsible_user_id: Number(intent.responsibleUserId) },
        }
      return {
        method: 'POST',
        path: '/api/v4/tasks',
        body: [
          {
            entity_id: Number(intent.dealId),
            entity_type: 'leads',
            text: intent.text,
            complete_till: Math.floor(Date.parse(intent.dueAt) / 1000),
            responsible_user_id: Number(intent.responsibleUserId),
          },
        ],
      }
    },
    async send(request) {
      try {
        const path = request.path.replace(/^\/api\/v4\//, '')
        const response = await (
          await amo()
        ).write(request.method === 'PATCH' ? 'PATCH' : 'POST', path, request.body)
        if (response.status < 200 || response.status >= 300) return ackFromStatus(response.status)
        if (path === 'tasks') {
          const createdId = embeddedFirstId(response.body, 'tasks')
          return createdId
            ? { outcome: 'succeeded', httpStatus: response.status, errorCode: null, createdId }
            : {
                outcome: 'unknown',
                httpStatus: response.status,
                errorCode: 'PROVIDER_SCHEMA_CHANGED',
                createdId: null,
              }
        }
        return {
          outcome: 'succeeded',
          httpStatus: response.status,
          errorCode: null,
          createdId: null,
        }
      } catch (error) {
        return ackFromError(error)
      }
    },
    async readback(intent, ack) {
      try {
        if (intent.kind === 'change_stage') {
          const deal = await this.deal(intent.dealId)
          return deal?.pipelineId === intent.pipelineId && deal.stageId === intent.stageId
        }
        if (intent.kind === 'change_assignee')
          return (await this.deal(intent.dealId))?.responsibleUserId === intent.responsibleUserId
        if (!ack.createdId) return null
        const task = record((await (await amo()).get(`tasks/${ack.createdId}`)).body)
        return safeId(task?.['entity_id']) === intent.dealId && task?.['entity_type'] === 'leads'
      } catch {
        return null
      }
    },
  }
}
