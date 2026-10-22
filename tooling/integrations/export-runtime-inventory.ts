import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { PRESETS } from '../../packages/connector-presets/src/index'
import {
  OAUTH_PROVIDER_IDS,
  oauthProviderSpec,
  type OAuthProviderId,
} from '../../packages/integration-runtime/src/registry'

// This is a generated audit baseline, never a second product catalog. Unknown provider facts stay
// null; an integrator preset does not establish that an official direct route is unavailable.
const root = fileURLToPath(new URL('../../', import.meta.url))
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
const oauthIds = new Set<string>(OAUTH_PROVIDER_IDS)
type ProductionObservation = {
  observedAt: string
  commitSha: string
  count: number
  providers: Array<{ id: string; method: string }>
  oauthConfiguration: Array<{ id: string; configured: boolean }>
}
const observationPath = process.argv[2]
const production = observationPath
  ? (JSON.parse(
      readFileSync(observationPath, 'utf8').replace(/^\uFEFF/, ''),
    ) as ProductionObservation)
  : null
if (
  production &&
  (production.commitSha !== commit ||
    production.count !== PRESETS.length ||
    production.providers.length !== PRESETS.length ||
    new Set(production.providers.map((provider) => provider.id)).size !== PRESETS.length ||
    PRESETS.some(
      (preset) =>
        !production.providers.some(
          (provider) => provider.id === preset.id && provider.method === preset.method,
        ),
    ))
)
  throw new Error('Production observation does not match this runtime tree')
const evidence = JSON.parse(
  readFileSync(
    new URL('../../docs/integrations/direct-auth-evidence.json', import.meta.url),
    'utf8',
  ),
) as { providers: Record<string, { targetClassification: string; requiredPrimitives?: string[] }> }
for (const id of Object.keys(evidence.providers))
  if (!PRESETS.some((preset) => preset.id === id)) throw new Error(`Stale audit evidence: ${id}`)

const providers = PRESETS.map((preset) => {
  const oauthId = preset.method === 'api' ? preset.oauth?.client : preset.id
  const oauth =
    oauthId && oauthIds.has(oauthId) ? oauthProviderSpec(oauthId as OAuthProviderId) : undefined
  const values = Object.fromEntries(
    preset.fields.map((field) => [
      field.key,
      field.default ?? field.placeholder ?? `{{${field.key}}}`,
    ]),
  )
  let template: ReturnType<Extract<typeof preset, { method: 'api' }>['build']> | undefined
  let templateError: string | null = null
  if (preset.method === 'api') {
    try {
      template = preset.build(values)
    } catch {
      templateError = 'NEEDS_VALIDATED_TENANT_INPUT'
    }
  }
  const auth = template?.auth['kind']
  const oauthConfigured =
    production?.oauthConfiguration.find((provider) => provider.id === oauthId)?.configured ?? null
  const nativeWebhook = preset.method === 'native' && preset.connectorKey === 'generic-webhook'
  const currentClassification =
    oauth && (oauthConfigured === true || auth === 'oauth2')
      ? 'direct_oauth'
      : nativeWebhook
        ? 'direct_webhook'
        : preset.method === 'integrator'
          ? null
          : auth === 'token_exchange'
            ? 'direct_application_auth'
            : auth === 'api_key_header' || auth === 'query_param'
              ? 'direct_api_key'
              : auth === 'basic' || auth === 'body_template'
                ? 'direct_other'
                : 'direct_api_token'
  const resourceTypes = template?.resources.map((resource) => resource['entityType']) ?? []
  return {
    providerId: preset.id,
    displayName: preset.name,
    category: preset.category,
    currentRoute: preset.method,
    direct: preset.method !== 'integrator',
    currentClassification,
    finalClassification: null,
    // Registry support is not evidence that credentials have been provisioned or consent tested.
    authType: nativeWebhook
      ? 'webhook_token_or_hmac'
      : (auth ?? (oauth ? 'native_token_or_oauth' : null)),
    supportedOAuthGrant: oauth ? 'authorization_code' : null,
    oauthAvailable: oauth ? true : null,
    oauthRuntimeSupported: !!oauth,
    oauthProductionConfigured: oauthConfigured,
    developerApplicationRequired: oauth ? true : null,
    applicationRegistrationUrl: null,
    authorizationEndpoint: oauth?.authorizeUrl ?? null,
    tokenEndpoint: oauth?.tokenUrl ?? null,
    tokenEndpointAllowlist: oauth?.tokenUrls ?? [],
    refreshMechanism: oauth
      ? 'runtime_refresh_token_when_issued; provider verification pending'
      : null,
    revokeDeauthorization: null,
    scopes: oauth?.scope ?? null,
    dynamicTenantDomainRequirements: {
      accountFields: preset.method === 'api' ? (preset.account ?? []) : [],
      nonSecretFields: preset.fields.filter((field) => !field.secret).map((field) => field.key),
      callbackContext: preset.method === 'api' ? (preset.oauth?.callback ?? null) : null,
      tokenResponseContext:
        preset.method === 'api' ? (preset.oauth?.tokenResponse?.values ?? null) : null,
    },
    webhookSupport: nativeWebhook ? true : null,
    apiBaseUrlTemplate: template?.baseUrl ?? null,
    rateLimits: null,
    providerIdentityAccountId: preset.method === 'api' ? (preset.account ?? []) : [],
    capabilities: { reads: preset.reads.en, resourceTypes },
    currentImplementationStatus:
      preset.method === 'integrator' ? 'legacy_integrator' : 'runtime_route_present_unverified',
    requiredBackendPrimitives: evidence.providers[preset.id]?.requiredPrimitives ?? [],
    officialAuthEvidence: evidence.providers[preset.id] ?? null,
    targetClassification:
      evidence.providers[preset.id]?.targetClassification ??
      (oauth ? 'direct_oauth' : currentClassification),
    migrationPath:
      preset.method === 'integrator'
        ? 'Verify official direct auth; implement adapter; smoke; migrate explicitly; retire legacy route'
        : 'Audit official auth options, lifecycle and production provisioning; retain verified connections',
    testScenario: nativeWebhook
      ? 'Create connection; signed event; normalize/persist; reject bad signature/replay; disconnect'
      : oauth
        ? 'Start; official consent; callback; identity/probe; sync; refresh/rotation; revoke; reconnect isolation'
        : 'Validate credentials; resolve account; real API read; normalize/sync; invalid credentials; disconnect',
    officialDocumentationUrl: preset.docsUrl,
    officialReviewStatus: 'pending',
    productionStatus: 'unverified',
    smokeStatus: 'not_run',
    blocker:
      oauthConfigured === false
        ? 'Production OAuth application credentials not configured; provider portal onboarding pending'
        : null,
    existingLimitation:
      preset.method === 'integrator' ? preset.reason.en : (preset.notes?.en ?? null),
    templateExtractionError: templateError,
  }
})

if (new Set(providers.map((provider) => provider.providerId)).size !== providers.length)
  throw new Error('Duplicate runtime provider id')
const snapshot = {
  schemaVersion: 1,
  source: 'runtime PRESETS evaluated from packages/connector-presets/src/index.ts',
  sourceCommit: commit,
  providerCount: providers.length,
  completionStatus: 'baseline_only_not_rollout_complete',
  productionObservation: production
    ? { observedAt: production.observedAt, commitSha: production.commitSha }
    : null,
  semantics:
    'null means not verified, never unavailable. Integrator routes require official review before final classification.',
  providers,
}
const directory = new URL('../../docs/integrations/', import.meta.url)
mkdirSync(directory, { recursive: true })
writeFileSync(
  new URL('runtime-inventory.json', directory),
  JSON.stringify(snapshot, null, 2) + '\n',
)
const cell = (value: unknown) =>
  String(value ?? 'pending')
    .replace(/\|/g, '\\|')
    .replace(/[\r\n]+/g, ' ')
const summary = [
  '# Runtime provider inventory — baseline',
  '',
  `Source commit: ${commit}. Records: ${providers.length}. Generated from runtime PRESETS.`,
  '',
  '**This is an execution backlog, not a completion or production readiness report.**',
  '',
  'All final classifications and real provider smoke tests remain pending. OAuth support and configured credentials do not prove a working authorization.',
  '',
  '| Provider id | Name | Current route | Runtime auth | Official candidate / runtime fallback | OAuth configured in production | Smoke |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  ...providers.map(
    (provider) =>
      `| ${[
        provider.providerId,
        provider.displayName,
        provider.currentRoute,
        provider.authType,
        provider.targetClassification,
        provider.oauthProductionConfigured,
        provider.smokeStatus,
      ]
        .map(cell)
        .join(' | ')} |`,
  ),
  '',
]
writeFileSync(new URL('runtime-inventory.md', directory), summary.join('\n'))
process.stdout.write(`Exported ${providers.length} runtime providers at ${commit}\n`)
