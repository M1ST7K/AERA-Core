from pathlib import Path


def replace_once(path: str, old: str, new: str):
    p = Path(path)
    text = p.read_text()
    count = text.count(old)
    if count != 1:
        raise SystemExit(f"{path}: expected one match, got {count}")
    p.write_text(text.replace(old, new))


replace_once(
    "packages/integration-runtime/src/runtime.ts",
    """      config?: Record<string, unknown>\n      /** Mapping version 1, committed atomically with the connection. */\n""",
    """      config?: Record<string, unknown>\n      /** Safe non-secret metadata persisted with the immutable creation audit event. */\n      auditDetails?: Record<string, string | number | boolean | null>\n      /** Mapping version 1, committed atomically with the connection. */\n""",
)
replace_once(
    "packages/integration-runtime/src/runtime.ts",
    """        details: {\n          providerKey: connection.providerKey,\n""",
    """        details: {\n          ...(input.auditDetails ?? {}),\n          providerKey: connection.providerKey,\n""",
)

replace_once(
    "apps/api/src/oauth-generic.ts",
    """  return rendered\n}\n\n/** Callback field carrying the authorization code (`code` for ordinary OAuth providers). */\n""",
    """  return rendered\n}\n\n/**\n * Effective granted OAuth scopes. RFC 6749 allows the token response to omit `scope` when it is\n * identical to the request; when it is present, the provider response is authoritative.\n */\nexport function oauthGrantedScopes(body: unknown, requestedScope?: string): string[] {\n  const record =\n    body && typeof body === 'object' && !Array.isArray(body)\n      ? (body as Readonly<Record<string, unknown>>)\n      : {}\n  const provided = record['scope']\n  if (provided !== undefined && typeof provided !== 'string')\n    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'OAuth token response scope is invalid')\n  const raw = provided ?? requestedScope\n  if (raw === undefined) return []\n  if (!raw.trim() || raw.length > MAX_SCOPE || UNSAFE_CONTEXT.test(raw))\n    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'OAuth token response scope is invalid')\n  const scopes = raw.trim().split(/\\s+/)\n  if (scopes.length > 100 || scopes.some((scope) => scope.length > 512 || UNSAFE_CONTEXT.test(scope)))\n    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'OAuth token response scope is invalid')\n  return [...new Set(scopes)]\n}\n\n/** Callback field carrying the authorization code (`code` for ordinary OAuth providers). */\n""",
)

replace_once(
    "apps/api/src/sources.ts",
    """type ConnectionOperationsDetailDto = ConnectionDetailDto & {\n  freshnessTargetSeconds: number\n  jobsTotal: number\n}\n""",
    """type ConnectionOperationsDetailDto = ConnectionDetailDto & {\n  owner: { id: string } | null\n  grantedScopes: string[]\n  freshnessTargetSeconds: number\n  jobsTotal: number\n}\n""",
)
replace_once(
    "apps/api/src/sources.ts",
    """export function isSecurityAdminAuditAction(action: AuditAction): boolean {\n  return SECURITY_ADMIN_AUDIT_ACTIONS.has(action)\n}\n\nfunction draftError(error: unknown): never {\n""",
    """export function isSecurityAdminAuditAction(action: AuditAction): boolean {\n  return SECURITY_ADMIN_AUDIT_ACTIONS.has(action)\n}\n\nfunction grantedScopeAuditDetails(scopes: readonly string[] | undefined) {\n  return scopes === undefined ? {} : { grantedScopes: scopes.join(' ') }\n}\n\nfunction grantedScopesFromAudit(value: unknown): string[] {\n  if (typeof value !== 'string' || value.length > 2_048) return []\n  return [...new Set(value.trim().split(/\\s+/).filter(Boolean))].slice(0, 100)\n}\n\nfunction draftError(error: unknown): never {\n""",
)
replace_once(
    "apps/api/src/sources.ts",
    """  credentials: Record<string, string>,\n  actorId: string,\n): Promise<ActivatedSourceDto> {\n""",
    """  credentials: Record<string, string>,\n  actorId: string,\n  grantedScopes?: readonly string[],\n): Promise<ActivatedSourceDto> {\n""",
)
replace_once(
    "apps/api/src/sources.ts",
    """    details: {},\n  })\n  const recovery = await enqueueRecovery(repo, connection, deps)\n""",
    """    details: grantedScopeAuditDetails(grantedScopes),\n  })\n  const recovery = await enqueueRecovery(repo, connection, deps)\n""",
)
replace_once(
    "apps/api/src/sources.ts",
    """    /** Vault payload written by a server flow (OAuth consent) instead of `secrets`. */\n    credentials?: Record<string, string>\n    /** Stable server-only identity used by retryable activation flows to resume after persistence. */\n""",
    """    /** Vault payload written by a server flow (OAuth consent) instead of `secrets`. */\n    credentials?: Record<string, string>\n    /** Effective OAuth consent scopes, already normalized server-side; never token material. */\n    grantedScopes?: readonly string[]\n    /** Stable server-only identity used by retryable activation flows to resume after persistence. */\n""",
)
replace_once(
    "apps/api/src/sources.ts",
    """        credentials: input.credentials ?? secretsForVault(input.secrets),\n        actorId: input.actorId,\n        ...(input.connectionId ? { id: input.connectionId } : {}),\n""",
    """        credentials: input.credentials ?? secretsForVault(input.secrets),\n        actorId: input.actorId,\n        auditDetails: grantedScopeAuditDetails(input.grantedScopes),\n        ...(input.connectionId ? { id: input.connectionId } : {}),\n""",
)
replace_once(
    "apps/api/src/sources.ts",
    """    const [records, jobs, mapping, versions, rules, issues] = await Promise.all([\n      repo.listRecords(),\n      repo.listSyncJobs(connection.id),\n      repo.getMapping(connection.id),\n      repo.listMappingVersions(connection.id),\n      repo.listLinkRules(),\n      repo.listDataQualityIssues(),\n    ])\n    const recent = [...jobs]\n""",
    """    const [records, jobs, mapping, versions, rules, issues, audit] = await Promise.all([\n      repo.listRecords(),\n      repo.listSyncJobs(connection.id),\n      repo.getMapping(connection.id),\n      repo.listMappingVersions(connection.id),\n      repo.listLinkRules(),\n      repo.listDataQualityIssues(),\n      repo.listAudit(),\n    ])\n    const connectionAudit = audit.filter(\n      (entry) => entry.targetType === 'connection' && entry.targetId === connection.id,\n    )\n    const created = connectionAudit\n      .filter((entry) => entry.action === 'connection_created')\n      .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))[0]\n    const scopeEntry = connectionAudit\n      .filter(\n        (entry) =>\n          (entry.action === 'connection_created' || entry.action === 'credential_changed') &&\n          typeof entry.details['grantedScopes'] === 'string',\n      )\n      .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))[0]\n    const recent = [...jobs]\n""",
)
replace_once(
    "apps/api/src/sources.ts",
    """    return c.json<ConnectionOperationsDetailDto>({\n      connection: connectionDto(connection, records, now(), latestJobs(jobs).get(connection.id)),\n      source: sourceDescription(connection),\n""",
    """    return c.json<ConnectionOperationsDetailDto>({\n      connection: connectionDto(connection, records, now(), latestJobs(jobs).get(connection.id)),\n      owner: created ? { id: created.actorId } : null,\n      grantedScopes: grantedScopesFromAudit(scopeEntry?.details['grantedScopes']),\n      source: sourceDescription(connection),\n""",
)

replace_once(
    "apps/api/src/oauth.ts",
    """  oauthAuthorizeScope,\n  oauthCallbackCodeParam,\n""",
    """  oauthAuthorizeScope,\n  oauthGrantedScopes,\n  oauthCallbackCodeParam,\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """  /** Existing connection this consent reconnects instead of creating a source. */\n  c?: string\n  n: string\n""",
    """  /** Existing connection this consent reconnects instead of creating a source. */\n  c?: string\n  /** Exact non-secret consent scope requested on the provider authorization page. */\n  scope?: string\n  n: string\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """    (state.c !== undefined && typeof state.c !== 'string') ||\n    (state.vals !== undefined &&\n""",
    """    (state.c !== undefined && typeof state.c !== 'string') ||\n    (state.scope !== undefined &&\n      (typeof state.scope !== 'string' ||\n        !state.scope.trim() ||\n        state.scope.length > 2_048 ||\n        /[\\u0000-\\u001f\\u007f]/.test(state.scope))) ||\n    (state.vals !== undefined &&\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """  credentials: Record<string, string>\n  properties: GoogleAnalyticsPropertyDto[]\n""",
    """  credentials: Record<string, string>\n  grantedScopes: string[]\n  properties: GoogleAnalyticsPropertyDto[]\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """        ...(reconnectId !== undefined ? { c: reconnectId } : {}),\n        n: nonce,\n""",
    """        ...(reconnectId !== undefined ? { c: reconnectId } : {}),\n        ...(authorizeScope ? { scope: authorizeScope } : {}),\n        n: nonce,\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """            {},\n            state.pkce ? oauthPkceVerifier(stateToken, deps.oauth!.stateSecret) : undefined,\n          )\n""",
    """            {},\n            state.scope,\n            state.pkce ? oauthPkceVerifier(stateToken, deps.oauth!.stateSecret) : undefined,\n          )\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """            credentials: oauthCredentials(exchange.tokens),\n            properties,\n""",
    """            credentials: oauthCredentials(exchange.tokens),\n            grantedScopes: exchange.grantedScopes,\n            properties,\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """            { ...grant.values, propertyId },\n            userId,\n          )\n""",
    """            { ...grant.values, propertyId },\n            userId,\n            {},\n            grant.grantedScopes,\n          )\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """              connectionId: `conn_ga4_${selectionId}`,\n            },\n          )\n""",
    """              connectionId: `conn_ga4_${selectionId}`,\n              grantedScopes: grant.grantedScopes,\n            },\n          )\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """  context: Readonly<Record<string, string>> = {},\n  pkceVerifier?: string,\n): Promise<{ tokens: OAuthTokens; values: Record<string, string>; tokenUrl: string }> {\n""",
    """  context: Readonly<Record<string, string>> = {},\n  requestedScope?: string,\n  pkceVerifier?: string,\n): Promise<{\n  tokens: OAuthTokens\n  values: Record<string, string>\n  tokenUrl: string\n  grantedScopes: string[]\n}> {\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """    if (response.status !== 200) throw exchangeFailed()\n    let tokens = oauthTokensFromPresetResponse(oauth, response.body, deps.now())\n""",
    """    if (response.status !== 200) throw exchangeFailed()\n    const grantedScopes = oauthGrantedScopes(response.body, requestedScope)\n    let tokens = oauthTokensFromPresetResponse(oauth, response.body, deps.now())\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """      values: oauthTokenResponseValues(oauth, response.body),\n      tokenUrl,\n""",
    """      values: oauthTokenResponseValues(oauth, response.body),\n      tokenUrl,\n      grantedScopes,\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """type GenericActivationOptions = {\n  displayName?: string\n  connectionId?: string\n}\n""",
    """type GenericActivationOptions = {\n  displayName?: string\n  connectionId?: string\n  grantedScopes?: readonly string[]\n}\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """    actorId,\n    category: CONNECTION_CATEGORY[preset.category] as ConnectionCategory,\n""",
    """    actorId,\n    category: CONNECTION_CATEGORY[preset.category] as ConnectionCategory,\n    ...(options.grantedScopes ? { grantedScopes: options.grantedScopes } : {}),\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """  actorId: string,\n  context: Record<string, string> = {},\n): Promise<ActivatedSourceDto> {\n""",
    """  actorId: string,\n  context: Record<string, string> = {},\n  grantedScopes?: readonly string[],\n): Promise<ActivatedSourceDto> {\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """    credentials,\n    actorId,\n  )\n""",
    """    credentials,\n    actorId,\n    grantedScopes,\n  )\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """    callbackValues,\n    pkceVerifier,\n  )\n""",
    """    callbackValues,\n    state.scope,\n    pkceVerifier,\n  )\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """        actorId,\n        context,\n      )\n    : activateGenericPreset(repo, deps, provider, credentials, state.vals ?? {}, actorId, context)\n""",
    """        actorId,\n        context,\n        exchange.grantedScopes,\n      )\n    : activateGenericPreset(repo, deps, provider, credentials, state.vals ?? {}, actorId, context, {\n        grantedScopes: exchange.grantedScopes,\n      })\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """  let tokens: OAuthTokens\n  try {\n    const response = await (deps.restTransport ?? safeGetJson)({\n""",
    """  let tokens: OAuthTokens\n  let grantedScopes: string[] = []\n  try {\n    const response = await (deps.restTransport ?? safeGetJson)({\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """    if (response.status !== 200 || (typeof reported === 'string' && reported !== portal))\n      throw exchangeFailed()\n    tokens = tokensFromResponse(response.body, deps.now())\n""",
    """    if (response.status !== 200 || (typeof reported === 'string' && reported !== portal))\n      throw exchangeFailed()\n    grantedScopes = oauthGrantedScopes(response.body)\n    tokens = tokensFromResponse(response.body, deps.now())\n""",
)
replace_once(
    "apps/api/src/oauth.ts",
    """    actorId,\n    category: CONNECTION_CATEGORY[preset.category] as ConnectionCategory,\n  })\n}\n""",
    """    actorId,\n    category: CONNECTION_CATEGORY[preset.category] as ConnectionCategory,\n    grantedScopes,\n  })\n}\n""",
)

test = r'''import type { EgressPolicy } from '@aera/connector-rest'
import { NO_CAPABILITIES, type AuditEntry, type Connection, type WorkspacePermission } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { Env } from './http'
import { oauthGrantedScopes } from './oauth-generic'
import { registerSourceRoutes } from './sources'

const connection: Connection = {
  id: 'conn_1',
  workspaceId: 'ws_1',
  kind: 'business',
  position: 1,
  providerKey: 'test-provider',
  providerVersion: '1',
  displayName: 'Test source',
  accountDescriptor: 'account-1',
  category: 'other',
  capabilities: NO_CAPABILITIES,
  health: { status: 'healthy', errorCount: 0 },
  createdAt: '2026-11-01T09:00:00.000Z',
}

const audit = (
  id: string,
  actorId: string,
  action: AuditEntry['action'],
  at: string,
  details: AuditEntry['details'],
  targetId = connection.id,
): AuditEntry => ({
  id,
  workspaceId: 'ws_1',
  actorId,
  action,
  targetType: 'connection',
  targetId,
  at,
  details,
})

function detailApp(entries: AuditEntry[]) {
  const permissions: WorkspacePermission[] = []
  const repo = {
    getConnection: async () => connection,
    listRecords: async () => [],
    listSyncJobs: async () => [],
    getMapping: async () => null,
    listMappingVersions: async () => [],
    listLinkRules: async () => [],
    listDataQualityIssues: async () => [],
    listAudit: async () => entries,
  } as unknown as WorkspaceRepository
  const app = new Hono<Env>()
  registerSourceRoutes(app, {
    runtime: {} as IntegrationRuntime,
    restEgress: {} as EgressPolicy,
    now: () => new Date('2026-11-02T12:00:00.000Z'),
    access: async (_context, permission = 'workspace.read') => {
      permissions.push(permission)
      return { repo, role: 'admin' }
    },
  })
  return { app, permissions }
}

describe('source owner and OAuth granted scopes', () => {
  it('uses provider-returned scope when present and requested scope when omitted', () => {
    expect(oauthGrantedScopes({}, 'crm.read crm.write crm.read')).toEqual([
      'crm.read',
      'crm.write',
    ])
    expect(oauthGrantedScopes({ scope: 'crm.read' }, 'crm.read crm.write')).toEqual(['crm.read'])
    expect(() => oauthGrantedScopes({ scope: ['crm.read'] }, 'crm.read')).toThrow()
  })

  it('keeps creator stable and returns only the latest scope-bearing credential metadata', async () => {
    const { app, permissions } = detailApp([
      audit('created', 'user_creator', 'connection_created', '2026-11-01T09:00:00.000Z', {
        providerKey: 'test-provider',
        grantedScopes: 'crm.read crm.write',
      }),
      audit('changed_old', 'user_admin', 'credential_changed', '2026-11-01T10:00:00.000Z', {
        grantedScopes: 'crm.read crm.write',
        secret: 'must-not-leak',
      }),
      audit('changed_latest', 'user_other', 'credential_changed', '2026-11-01T11:00:00.000Z', {
        grantedScopes: 'crm.read',
        secret: 'must-not-leak',
      }),
      audit(
        'other',
        'user_other',
        'credential_changed',
        '2026-11-01T12:00:00.000Z',
        { grantedScopes: 'other.scope' },
        'conn_other',
      ),
    ])
    const response = await app.request('/workspaces/ws_1/connections/conn_1')
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body['owner']).toEqual({ id: 'user_creator' })
    expect(body['grantedScopes']).toEqual(['crm.read'])
    expect(JSON.stringify(body)).not.toContain('must-not-leak')
    expect(permissions).toEqual(['integrations.read'])
  })
})
'''
Path("apps/api/src/source-owner-scopes.test.ts").write_text(test)
