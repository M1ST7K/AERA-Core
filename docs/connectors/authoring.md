# Writing a connector

1. Create `packages/connector-<name>` depending only on `@aera/connector-sdk` and `@aera/domain`.
2. Export a `ConnectorDefinition` built with `defineConnector({...})`:
   - `key`, `displayName`, `version`, `categories` (discovery metadata only), `emits`;
   - `authStrategy`;
   - `capabilities` via `defineCapabilities({...})`. Declare only what the provider really
     supplies; behaviour is driven by these flags (ADR-006);
   - `testConnection`, `startInitialSync`, `runIncrementalSync`, and optionally
     `runReconciliation`, `handleWebhook`, `registerWebhooks`, `unregisterWebhooks`;
   - `normalize({ envelope, payload })`, which must be **pure**: no I/O, no clock, no randomness.
3. Throw `ConnectorError(code)` using the shared taxonomy (`AUTH_EXPIRED`, `RATE_LIMITED` with
   `retryAfterSeconds`, `PROVIDER_UNAVAILABLE`, …). Retries and health states are handled by
   the platform.
4. Never log payloads or credentials. Use `redactSecrets` for any diagnostic output.
   - Universal REST `staticHeaders` are **non-secret configuration only** (for example tenant IDs,
     API versions, or feature flags). Their values are stored with connection configuration.
   - Authentication material must use the connector auth strategy and `CredentialVault`; the REST
     validator rejects reserved and secret-like static header names such as `Authorization`,
     `X-Api-Key`, `X-Auth-Token`, and `X-Client-Secret`.
5. Add `src/contract.test.ts`:

```ts
import { describeConnectorContract } from '@aera/connector-testkit'
describeConnectorContract('my-provider', () => createMyHarness())
```

6. Run `pnpm test:contracts`. Every applicable section (auth, capabilities, sync, webhook,
   normalization, reconciliation, idempotency) must pass.

Core packages must not be modified for a new connector unless an ADR documents a genuine
canonical gap.
