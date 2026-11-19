import { randomBytes } from 'node:crypto'
import {
  createGenericWebhookConnector,
  GENERIC_ENTITY_TYPES,
  GENERIC_WEBHOOK_KEY,
  type GenericEntityType,
} from '@aera/connector-generic-webhook'
import {
  compilePreset,
  accountLoginPreset,
  CONNECTION_CATEGORY,
  discoverPresetValues,
  PresetError,
  PRESETS,
  presetById,
  isOAuthOnly,
  publicPreset,
  readPresetValues,
  type IntegratorPreset,
  type NativePreset,
  type Preset,
} from '@aera/connector-presets'
import { DraftError, validateRestDraft } from '@aera/connector-rest'
import { isConnectorError } from '@aera/connector-sdk'
import type {
  ActivatedPresetSourceDto,
  ConnectorPresetDto,
  ConnectorPresetsDto,
} from '@aera/contracts'
import {
  EntitlementError,
  MAPPABLE_STATES,
  type ConnectionCategory,
  type OutcomeState,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { activateAmoSource, type AmoRouteDeps } from './amocrm'
import { HttpError, jsonObject, type Env } from './http'
import { connectionDto } from './present'
import { RateLimiter } from './rate-limit'
import { activateRestSource, assertDraftValid, type SourceRouteDeps } from './sources'
import { verifyTBankReadableAccess } from './tbank-preset-access'

export type PresetRouteDeps = SourceRouteDeps &
  Pick<AmoRouteDeps, 'amoTransport' | 'amoOAuth'> & {
    requireUser: (c: Context<Env>) => Promise<string>
  }

const localeOf = (c: Context<Env>): 'ru' | 'en' => (c.req.query('locale') === 'en' ? 'en' : 'ru')

function presetErrorFields(error: unknown): never {
  if (error instanceof PresetError)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', error.errors)
  if (isConnectorError(error))
    throw new HttpError(502, `SOURCE_${error.code}`, `errors.source.${error.code}`)
  if (error instanceof DraftError) {
    // The live probe failed: the system refused a resource (bad key, missing rights, outage).
    // That is about the key, not about a form field, so it is reported as a source error.
    const probe = Object.entries(error.errors).find(([key]) => PROBE_FAILURE.test(key))
    if (probe && Object.keys(error.errors).length === 1)
      throw new HttpError(502, `SOURCE_${probe[1]}`, `errors.source.${probe[1]}`, {
        resource: probe[0].slice('resources.'.length),
      })
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', error.errors)
  }
  throw error
}

/** `resources.<key>` (no index): the probe of that resource failed with a connector error code. */
const PROBE_FAILURE = /^resources\.[a-z][a-z0-9_]*$/

function displayNameOf(body: Record<string, unknown>, preset: Preset): string {
  const requested = typeof body['displayName'] === 'string' ? body['displayName'].trim() : ''
  if (requested.length > 80)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { displayName: 'INVALID' })
  return requested || preset.name
}

function valuesOf(body: Record<string, unknown>): Record<string, unknown> {
  const values = body['values']
  if (!values || typeof values !== 'object' || Array.isArray(values))
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { values: 'REQUIRED' })
  return values as Record<string, unknown>
}

type WebhookStatusMaps = Partial<Record<string, Record<string, OutcomeState>>>

/**
 * An explicit second webhook stream may be labelled by a tenant operator. This is
 * NOT an authenticated upstream identity; it is only a namespace for an intentional
 * independently configured stream. The default still blocks accidental duplicates.
 */
function optionalFlowKey(values: Record<string, unknown>): string | undefined {
  const value = values['flowKey']
  if (value === undefined || value === '') return undefined
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/.test(value))
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
      flowKey: 'INVALID_FORMAT',
    })
  return value
}

function canonicalStatusMaps(entityTypes: GenericEntityType[]): WebhookStatusMaps {
  const result: WebhookStatusMaps = {}
  for (const type of entityTypes) {
    const states = MAPPABLE_STATES[type]
    if (!states) continue
    result[type] = Object.fromEntries(states.map((state) => [state, state])) as Record<
      string,
      OutcomeState
    >
  }
  return result
}

function mergedStatusMaps(
  entityTypes: GenericEntityType[],
  configured: WebhookStatusMaps | undefined,
): WebhookStatusMaps {
  const result = canonicalStatusMaps(entityTypes)
  for (const [type, statuses] of Object.entries(configured ?? {}))
    result[type] = { ...(result[type] ?? {}), ...statuses }
  return result
}

async function createWebhookSource(
  repo: WorkspaceRepository,
  deps: PresetRouteDeps,
  input: {
    preset: Preset
    entityTypes: GenericEntityType[]
    flowKey?: string
    statusMaps?: WebhookStatusMaps | undefined
    /** Some event maps advertising spend (an ad cabinet through an integration platform). */
    adSpend?: boolean
    displayName: string
    actorId: string
  },
): Promise<ActivatedPresetSourceDto> {
  // Generic webhooks/integrators have no provider-attested account or flow ID.
  // Until an authenticated flow-ID contract exists, one active source per preset
  // is the only fail-closed scope: issuing a fresh secret must not create clones.
  // Old NULL-identity rows also reserve the preset, even before migration 0082.
  const samePreset = (await repo.listConnections()).filter(
    (connection) =>
      connection.providerKey === GENERIC_WEBHOOK_KEY &&
      connection.health.status !== 'disconnected' &&
      connection.config?.['template'] === input.preset.id,
  )
  const duplicate = samePreset.some((connection) =>
    input.flowKey
      ? connection.config?.['flowKey'] === input.flowKey
      : !connection.config?.['flowKey'],
  )
  if (duplicate) throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
  // Auxiliary sources have no business-slot entitlement. Do not permit an unlimited
  // number of user-declared stream namespaces to exhaust tenant resources.
  if (samePreset.length >= 10)
    throw new HttpError(409, 'WEBHOOK_FLOW_LIMIT', 'errors.entitlementExceeded')

  // Shown once in the response; afterwards it exists only encrypted in the vault.
  const secret = randomBytes(32).toString('base64url')
  let connection
  try {
    connection = await deps.runtime.addConnection(repo, {
      connector: createGenericWebhookConnector({
        entityTypes: input.entityTypes,
        verification: 'token',
        ...(input.preset.id === 'tilda' ? { payloadFormat: 'tilda' as const } : {}),
        adSpend: input.adSpend === true,
      }),
      kind: 'auxiliary',
      displayName: input.displayName,
      accountDescriptor: input.preset.name,
      category: CONNECTION_CATEGORY[input.preset.category] as ConnectionCategory,
      // Atomic UNIQUE in 0082 protects concurrent creates after the legacy precheck.
      // This is an exclusive preset reservation, NOT a provider-attested account ID.
      sourceIdentity: `webhook-preset:${input.preset.id}${input.flowKey ? `:${input.flowKey}` : ''}`,
      credentials: { webhookSecret: secret },
      actorId: input.actorId,
      config: {
        verification: 'token',
        template: input.preset.id,
        entityTypes: input.entityTypes,
        ...(input.flowKey ? { flowKey: input.flowKey } : {}),
      },
      mapping: {
        statusMaps: mergedStatusMaps(input.entityTypes, input.statusMaps),
        requiredFields: [],
      },
    })
  } catch (error) {
    if (error instanceof EntitlementError)
      throw new HttpError(409, 'ENTITLEMENT_EXCEEDED', 'errors.entitlementExceeded')
    if (error instanceof Error && error.message === 'Webhook flow limit reached')
      throw new HttpError(409, 'WEBHOOK_FLOW_LIMIT', 'errors.entitlementExceeded')
    if (error instanceof Error && error.message === 'Connection already exists')
      throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
    throw error
  }
  const now = deps.now()
  return {
    connection: connectionDto(connection, [], now),
    jobId: null,
    jobState: null,
    webhook: {
      path: `/v1/webhooks/${encodeURIComponent(repo.workspaceId)}/${encodeURIComponent(connection.id)}`,
      header: 'X-AERA-Token',
      secret,
    },
  }
}

async function createIntegratorSource(
  repo: WorkspaceRepository,
  deps: PresetRouteDeps,
  preset: IntegratorPreset,
  displayName: string,
  actorId: string,
  rawValues: Record<string, unknown>,
): Promise<ActivatedPresetSourceDto> {
  const flowKey = optionalFlowKey(rawValues)
  const entityTypes = [...new Set(preset.events.map((e) => e.entityType))] as GenericEntityType[]
  return createWebhookSource(repo, deps, {
    preset,
    entityTypes,
    ...(flowKey !== undefined ? { flowKey } : {}),
    statusMaps: preset.statusMaps,
    // Spend is claimed only for ad cabinets whose route exports spend (ADR-018); analytics or
    // listing statistics never make spend look like a known 0.
    adSpend:
      preset.category === 'advertising' &&
      preset.events.some(
        (e) =>
          e.entityType === 'marketing_performance' &&
          (e.fields.spend !== undefined || e.fields.spend_minor !== undefined),
      ),
    displayName,
    actorId,
  })
}

async function createNativeWebhookSource(
  repo: WorkspaceRepository,
  deps: PresetRouteDeps,
  preset: NativePreset,
  displayName: string,
  actorId: string,
  rawValues: Record<string, unknown>,
): Promise<ActivatedPresetSourceDto> {
  let values: Record<string, string>
  try {
    values = readPresetValues(preset, rawValues).values
  } catch (error) {
    return presetErrorFields(error)
  }
  const allowed = new Set(preset.entityTypes ?? GENERIC_ENTITY_TYPES)
  const entityTypes = (values['entityTypes'] ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value): value is GenericEntityType => allowed.has(value as GenericEntityType))
  if (entityTypes.length === 0)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', {
      entityTypes: 'REQUIRED',
    })
  return createWebhookSource(repo, deps, {
    preset,
    entityTypes: [...new Set(entityTypes)],
    ...(optionalFlowKey(values) !== undefined ? { flowKey: optionalFlowKey(values)! } : {}),
    displayName,
    actorId,
  })
}

/**
 * Integration catalog: lists presets and creates a connection from one. Every provider call
 * runs here, server-side, through the existing REST / amoCRM / generic-webhook paths.
 */
export function registerPresetRoutes(app: Hono<Env>, deps: PresetRouteDeps) {
  const limiter = new RateLimiter(deps.now, 30, 60_000)
  const cache = new Map<'ru' | 'en', ConnectorPresetDto[]>()

  app.get('/connector-presets', async (c) => {
    await deps.requireUser(c)
    const locale = localeOf(c)
    let presets = cache.get(locale)
    if (!presets) {
      presets = PRESETS.map((p) => publicPreset(p, locale))
      cache.set(locale, presets)
    }
    c.header('cache-control', 'private, max-age=300')
    return c.json<ConnectorPresetsDto>({ locale, presets })
  })

  const activatePreset = async (c: Context<Env>) => {
    const { repo } = await deps.access(c, 'integrations.manage')
    if (!limiter.allow(c.get('userId')))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    let preset = presetById(c.req.param('presetId') ?? '')
    if (!preset) throw new HttpError(404, 'PRESET_NOT_FOUND', 'errors.presetNotFound')
    // Wazzup Label requires account-specific partner OAuth, not an arbitrary
    // generic webhook impersonating a verified customer account. Keep historical
    // sources readable, but never mint a new unauthenticated Albato Wazzup source.
    if (preset.id === 'wazzup')
      throw new HttpError(409, 'OAUTH_NOT_CONFIGURED', 'errors.oauthNotConfigured')
    // New official connections must never silently fall back to unaudited manual
    // credential collection. The OAuth/install and account-login routes are the
    // only authoritative onboarding paths. Existing connections and their sync
    // are unchanged: this rejects creation through the legacy preset endpoint.
    if (preset.id === 'bitrix24')
      throw new HttpError(409, 'OAUTH_REQUIRED', 'errors.oauthRequired', { provider: preset.id })
    if (preset.id === 'moysklad' && !c.req.path.endsWith('/login'))
      throw new HttpError(409, 'ACCOUNT_LOGIN_REQUIRED', 'errors.presetInvalid', {
        provider: preset.id,
      })
    if (c.req.path.endsWith('/login')) {
      if (preset.method !== 'api' || !preset.accountLogin)
        throw new HttpError(409, 'ACCOUNT_LOGIN_UNSUPPORTED', 'errors.presetInvalid')
      preset = accountLoginPreset(preset)
    }
    const body = await jsonObject(c)
    const displayName = displayNameOf(body, preset)
    const actorId = c.get('userId')

    if (preset.method === 'integrator')
      return c.json<ActivatedPresetSourceDto>(
        await createIntegratorSource(
          repo,
          deps,
          preset,
          displayName,
          actorId,
          body['values'] === undefined ? {} : valuesOf(body),
        ),
        201,
      )

    if (preset.method === 'native') {
      if (preset.connectorKey === GENERIC_WEBHOOK_KEY)
        return c.json<ActivatedPresetSourceDto>(
          await createNativeWebhookSource(repo, deps, preset, displayName, actorId, valuesOf(body)),
          201,
        )
      if (preset.connectorKey !== 'amocrm')
        throw new HttpError(500, 'PRESET_INVALID', 'errors.presetInvalid')
      const values = valuesOf(body)
      const activated = await activateAmoSource(
        repo,
        deps,
        { address: values['address'], accessToken: values['accessToken'], displayName },
        actorId,
      )
      return c.json<ActivatedPresetSourceDto>({ ...activated, webhook: null }, 201)
    }

    // OAuth-only systems have no key to paste: they connect through /sources/oauth/:provider.
    if (isOAuthOnly(preset))
      throw new HttpError(409, 'OAUTH_REQUIRED', 'errors.oauthRequired', { provider: preset.id })
    const values = valuesOf(body)
    // SQNS does not expose a verified account identity. Reject a second active source
    // before making provider requests or persisting any user-entered token. Activation
    // repeats this check under the workspace-scoped singleton/DB uniqueness guard.
    if (preset.id === 'sqns') {
      const exists = (await repo.listConnections()).some(
        (source) =>
          source.providerKey === 'rest-api' &&
          source.health.status !== 'disconnected' &&
          source.config?.['template'] === 'sqns',
      )
      if (exists) throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
    }
    const transport = deps.restTransport ? { transport: deps.restTransport } : {}
    const input = await discoverPresetValues(preset, values, {
      policy: deps.restEgress,
      ...transport,
    }).catch(presetErrorFields)
    const compiled = (() => {
      try {
        return compilePreset(preset, input)
      } catch (error) {
        return presetErrorFields(error)
      }
    })()
    // A limited T-API token may authorize bank-account details but not statements.
    // Verify an actual provider read for the exact selected account before allowing
    // the statement resource to be marked unavailable rather than inventing payments.
    if (preset.id === 'tbank')
      await verifyTBankReadableAccess(compiled.config, compiled.secrets, {
        policy: deps.restEgress,
        ...transport,
        now: deps.now,
      }).catch(presetErrorFields)
    // The existing probe: one live page of every resource, validated against the mapping.
    const draft = await validateRestDraft(
      {
        connection: {
          baseUrl: compiled.config.baseUrl,
          auth: compiled.config.auth,
          staticHeaders: compiled.config.staticHeaders,
          ...(compiled.config.timezone ? { timezone: compiled.config.timezone } : {}),
          template: preset.id,
        },
        resources: compiled.config.resources,
        secrets: compiled.secrets,
        fieldMaps: compiled.fieldMaps,
        statusMaps: compiled.statusMaps,
      },
      { policy: deps.restEgress, ...transport },
    ).catch(presetErrorFields)
    assertDraftValid(draft)
    const activated = await activateRestSource(repo, deps, {
      draft,
      secrets: compiled.secrets,
      displayName,
      links: [],
      actorId,
      category: CONNECTION_CATEGORY[preset.category] as ConnectionCategory,
      // Only the validated built-in SQNS catalog preset can use the workspace singleton.
      // The generic REST wizard must still prove a provider account identity.
      ...(preset.id === 'sqns' ? { allowSqnsSingleton: true as const } : {}),
    })
    return c.json<ActivatedPresetSourceDto>({ ...activated, webhook: null }, 201)
  }
  app.post('/workspaces/:workspaceId/sources/presets/:presetId', activatePreset)
  app.post('/workspaces/:workspaceId/sources/presets/:presetId/login', activatePreset)
}
