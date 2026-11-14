# MoySklad Vendor integration — current installation and activation contract (14 Nov 2026)

Scope: **Core only**. Website SDK iframe and owner handoff are separately implemented in Website draft PR #429. Production must not be declared installed/connected without a real provider event, owner consent and successful ingestion.

## Prepared official descriptor (not yet published)

- Source: [moysklad-vendor-descriptor.xml](./moysklad-vendor-descriptor.xml) (official Vendor v2 namespace/XSD).
- Main iframe `https://aera-platform.ru/moysklad-vendor/iframe` requests `<user-context/>`; it **must** be deployed before publishing this descriptor.
- Vendor `endpointBase=https://api.aera-platform.ru/v1` and provider-added suffix lead to the authenticated Core install ingress.
- Only `scope=custom` with `<view/>` for `customerOrder`, `paymentIn`, `retailDemand`, `retailSalesReturn`, `company`, `good` and `warehouse`. In AERA's preset the reference resources `counterparty` map to `company`, `product/variant/service/bundle` to `good`, `store` to `warehouse`.
- XSD and actual customer permission responses must be validated in the developer account; do not upgrade to `admin` scope as a workaround. If a read is denied, revise only the required view permission after investigating the provider's exact granted permissions.
- **Never submit this descriptor while the Core and Website draft code is not deployed.** An official Install event delivered to a nonexistent route would be rejected.

## Provider identity and secrets

- Official app ID: `146d9605-e646-489c-b8c0-403a341a396d`; appUid `aera.aera`; status: **developer draft**, not published. The real developer secret remains only in the encrypted VPS runtime.
- Exact environment keys: `AERA_MOYSKLAD_VENDOR_APP_ID`, `AERA_MOYSKLAD_VENDOR_APP_UID`, `AERA_MOYSKLAD_VENDOR_SECRET_KEY`. Never echo secret/token in chat, GitHub, files or log output.
- SDK iframe sourceUrl: `https://aera-platform.ru/moysklad-vendor/iframe`, `useContextKey="false"`, `<uses><user-context/></uses>` as in official example. Only `online.moysklad.ru` may embed this route; rest of Website remains DENY.

## Critical endpointBase: provider appends its standard suffix

**Descriptor `<vendorApi><endpointBase>https://api.aera-platform.ru/v1</endpointBase></vendorApi>`**, NOT `https://api.aera-platform.ru/v1/vendor/moysklad`.

The official Vendor API composes the installation URI as:

```text
{endpointBase}/api/moysklad/vendor/1.0/apps/{appId}/{accountId}
```

AERA Core's signed, rate-bounded ingress now mounts:

```text
PUT    https://api.aera-platform.ru/v1/api/moysklad/vendor/1.0/apps/{appId}/{accountId}
DELETE https://api.aera-platform.ru/v1/api/moysklad/vendor/1.0/apps/{appId}/{accountId}
```

The former `/v1/vendor/moysklad/apps/*` was an incorrect assumption about the supplier protocol. It was not a usable descriptor endpoint; changed in the current Core draft PR #536. Confirm the actual public reverse proxy route with a test-only unsigned request: expect a fast authorization denial (401), **not** 404. Do not send real vendor JWTs or raw customer grants from tests.

## Lifecycle

1. Signed Vendor event HS256/JTI and app/account validated transactionally; read-only `scope=custom` grants encrypted; respond `SettingsRequired`, never bind an AERA tenant from callback alone.
2. On official iframe load, JS Widget SDK gets one-time user-context token; API verifies it against MoySklad `/context/user` under provider-signed JWT. Only `admin` gets a ten-minute one-use ticket. No account/password or pasted API key.
3. Separately authenticated **AERA workspace owner** confirms ticket in `/connect`. Core checks account and app identity, first actual JSON API read, creates scoped encrypted REST source + durable initial worker sync.
4. Only **after** recorded initial job `succeeded` and exact source is healthy may API-only reconciler (migration 0114) send official `PUT https://apps-api.moysklad.ru/api/vendor/1.0/apps/{appId}/{accountId}/status` with `{ "status": "Activated" }`. Provider ACK saved; failures retried; no Vendor service secret in worker. Signed Suspend/Uninstall/Resume revoke source credentials and block late activation.

## QA and release blockers

- Source branches: Core draft [#536](https://github.com/M1ST7K/AERA-Core/pull/536), Website draft [#429](https://github.com/M1ST7K/AERA-Website/pull/429), not merged/deployed.
- A live signed install, owner admin claim, first data import and provider Activated ACK have **not** been observed. The last read-only production DB snapshot had 0 Vendor installations.
- Run manual exact-head tests/typecheck, migration 0113+0114 on DB copy, HTTPS probe, real test-tenant iframe/owner/first-sync E2E. The 2 GiB VPS is insufficient for unrestricted full Core TypeScript build.
- The draft descriptor currently points to a placeholder. Only replace it after authorized deployment and successful route probe. No production deploy without separate owner approval; CI is not a release gate.

Official: https://dev.moysklad.ru/doc/api/vendor/1.0/ ; https://github.com/moysklad/node-js-demo-app
