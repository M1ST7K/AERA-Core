# Direct integration rollout — observed baseline, 2026-10-23

This wave establishes the execution inventory and repairs two stale GA4 test fixtures. It does
**not** implement or deploy the requested full provider rollout. No provider is declared accepted
from catalog presence, application variables, a documentation page, or a mocked contract test.

## Runtime authority and production evidence

- Core `main` and the running production API reported
  `3afb855b9db3fbe8584e7c7272d4ad657e53b761` during this audit.
- The actual production `PRESETS` contained **77 entries**: 47 API, 28 integrator, 2 native.
- Five providers have both a legacy integrator id and a direct id. Thus 77 route records correspond
  to 72 named systems today; neither number is a constant in the exporter.
- API, worker, database and Website containers were healthy at observation time.
- Fourteen OAuth application specs exist in the server registry. Only `google-analytics` had all
  three required application variables in the running API. Values were not printed or exported.
- WooCommerce's separate store key approval flow is implemented without a central OAuth app;
  it must be audited separately from the fourteen registry application specs.

| Legacy id          | Existing direct id | Migration constraint                                             |
| ------------------ | ------------------ | ---------------------------------------------------------------- |
| yandex_direct      | yandex-direct      | Application and provider API approval, real reporting acceptance |
| vk_ads             | vk-ads             | AERA app and real account acceptance                             |
| google_ads         | google-ads         | OAuth app, developer token/access, reporting acceptance          |
| meta_ads           | meta-ads           | Correct app permissions, account identity and token lifecycle    |
| google_analytics_4 | google-analytics   | Real GA4 acceptance; preserve historical source data             |

Do not silently delete those legacy ids or rewrite existing connections. Retire the route only
after the direct replacement and an explicit migration path pass acceptance.

## Machine-readable inventory

- [runtime-inventory.json](runtime-inventory.json): generated field matrix for **every** runtime id.
- [runtime-inventory.md](runtime-inventory.md): generated table of all runtime records.
- [production-observation-2026-10-23.json](production-observation-2026-10-23.json): credential-free
  observation taken **inside the running API container**, with the actual build SHA and route ids.
- [direct-auth-evidence.json](direct-auth-evidence.json): initial official auth findings, keyed by
  runtime id. These are candidate routes, not a second catalog or proof of readiness.

Rebuild against a matching source checkout from the repository root:

```powershell
pnpm --filter @aera/api exec tsx ../../tooling/integrations/export-runtime-inventory.ts ../../docs/integrations/production-observation-2026-10-23.json
pnpm exec prettier --write docs/integrations/runtime-inventory.json docs/integrations/runtime-inventory.md
```

Omit the observation argument when exporting a new source tree whose production SHA is not yet
observed. A mismatched SHA, count, duplicate id, missing id or changed route rejects the supplied
observation. Never edit the generated catalog records as product configuration.

`null` means unknown, not unsupported. `finalClassification` stays null until the official auth
review and implementation/acceptance decision are complete. `integrator_only` is not inferred from
today's integrator implementation. `productionStatus=unverified` and `smokeStatus=not_run` are
intentional: no real provider authorization or event ingestion smoke was performed in this wave.

## Existing OAuth foundation and gaps

Reuse the current foundation:

- `OAuthPresetConfig` already supports validated dynamic scopes, callback context, token-response
  context, unusual callback parameter names and provider-specific exchange mappings.
- The server chooses allowlisted per-connection token endpoints; refresh validates the endpoint
  again. Arbitrary browser-supplied token URLs remain prohibited.
- The signed state carries provider, workspace, user, nonce and expiry. TTL is ten minutes.
- Vault encryption is AES-256-GCM with workspace/connection AAD.
- Existing credential refresh supports expiry, refresh tokens and persisted replacement credentials.

Required gaps before broad production acceptance:

1. `apps/api/src/oauth.ts` uses `UsedNonces`, an in-process map. Replay protection must become atomic
   and durable across restarts and multiple API instances. Provider one-time codes are not a
   replacement for AERA state consumption.
2. PKCE challenge/verifier support was not found in the existing generic OAuth start/exchange path.
   Implement and test it for supported/required providers, keeping the verifier server-side.
3. `runtime.removeConnection()` unregisters connector webhooks when implemented, deletes the vault
   credential, and marks the source disconnected. A generic provider-side authorization revoke
   contract is absent. Webhook unregister errors are currently swallowed; cleanup retry policy
   needs explicit treatment.
4. Reconnect is deliberately restricted when the preset cannot prove provider account identity.
   Preserve that restriction and add verified identities before enabling reconnect for more sources.
5. Existing generic tests do not constitute a provider-specific contract or real smoke for all
   catalog providers. Track those separately for every id in the inventory.

## Test fixture recovery

The initial targeted OAuth run had 32 passes and two failures on the unchanged source baseline:

- The configuration test still used the obsolete Website GA4 callback; current server configuration
  correctly requires `/v1/oauth/callback/google-analytics` on the API.
- The fake GA4 transport returned purchase dimensions for the newly added traffic resource, making
  selection fail provider validation.

The fixtures now use the current callback and distinct purchase/traffic responses. The test still
rejects the old callback, and now verifies that sync persists both an order and
`marketing_performance`. Production validation and OAuth restrictions were not weakened.

Validation:

- API typecheck: passed.
- Inventory exporter strict typecheck and targeted ESLint: passed.
- OAuth API/generic/routing/context/token-endpoint suite: 34 tests passed before the final additional
  assertions; the three API OAuth files were rerun after those assertions: 31/31 passed.
- All connector contracts: 443/443 passed.
- Infrastructure isolation: 35/35 passed.
- Full `pnpm check`: stopped at the pre-existing repository file-budget gate: the baseline already
  tracks 623 files against a 550-file budget. This is a local repository gate failure, not a passing
  check and not the infrastructure CI issue. The budget was not raised to hide it.
- Full `pnpm format:check`: found formatting drift in 29 unchanged baseline files, including client
  files outside this task. Changed files pass targeted Prettier checks; unrelated files were not
  reformatted.

## External portal observation

The available Google Cloud session opened a first-use Google Cloud Terms of Service screen. Its
account picker contained one account. No application was created, no terms accepted, no new scopes
granted and no production secret modified. Existing GA4 variables do not establish that this browser
account owns the existing AERA Google project. Resolve account/project ownership and onboarding
before changing the Google application.

## Active execution backlog

1. Complete official provider-by-provider review of all inventory fields; initial evidence covers
   only part of the catalog. In particular verify OAuth options for existing token/API providers.
2. Close generic state/PKCE/revoke gaps with security regressions and durable tenant isolation.
3. Provision applications using accessible provider accounts; record the exact independent blockers.
4. Implement CRM, ads/analytics, commerce, telephony, messaging, email, forms/booking and remaining
   routes in separate production waves. Each needs provider contracts and real acceptance evidence.
5. Audit discovery categories (CRM, advertising, analytics, ecommerce, accounting, payments, forms,
   CMS, telephony, messaging, email, booking, support, productivity). Add only supportable providers
   with an acceptance scenario; no new provider was added in this baseline wave.
6. Update Website runtime capabilities only after the required Core route is deployed. Core and
   Website must use separate PRs; Desktop/Mobile remain outside this task.
7. Perform production deploy, real smoke, retention cleanup and final all-provider report for each
   accepted wave. This documentation/test-only baseline does not require a production rebuild.
