# ADR-018: Ad spend as auxiliary data and a general OAuth provider registry

- Status: Accepted
- Date: 2026-10-10

## Context

Owners ask what their advertising returns. AERA had no notion of advertising cost, and OAuth
consent (ADR-017) was hard-coded to amoCRM and Bitrix24. The ad cabinets our buyers use
(Яндекс Директ, VK Реклама, Google Ads, Meta) and Google Analytics 4 are reachable only, or most
simply, through OAuth applications.

## Decision

- **Spend on `marketing_performance`.** Ad cost uses the existing `marketing_performance`
  canonical fact (one row per day × campaign from direct ad APIs: `periodStart`/`periodEnd`,
  `campaignId`/`campaignName`, `spend` in integer minor units + currency, impressions, clicks)
  instead of a second spend type. It gains an optional `utm` the customer declares for the
  campaign's links. A new capability `adSpend` says a source's marketing facts carry spend: REST
  sources declare it when the mapping maps a cost, integration-platform sources only for ad
  cabinets whose route exports spend. Email or analytics events never make spend look like a
  known 0. Connection category `advertising`. No schema change.
- **Auxiliary.** `connectionKindFor(capabilities)`: a source with `adSpend` or
  `marketingPerformance` and no business entity capability is auxiliary and never takes one of
  the 1–3 business slots (ADR-004). REST activation and the OAuth start use it.
- **Metrics.** `ad_spend` (VERIFIED), `cost_per_lead` = spend / new intents, `cac` = spend /
  customers whose first verified payment is in the period, `romi` = (verified paid − spend) /
  spend (all DERIVED). Spend has no `RevenueType`; ROMI never uses expected or committed
  revenue (ADR-008). No spend source → `null` with `SPEND_SOURCE_NOT_CONNECTED`, rendered «—».
  Spend in another currency is excluded and degrades the spend metrics.
- **Per-campaign ROMI** only through deterministic attribution (ADR-009): a payment counts for a
  campaign when its first deterministic touch carried that campaign's declared `utm_campaign`
  (and `utm_source` when declared) and exactly one campaign claims that value. Otherwise the
  campaign's revenue and ROMI are `null`; the workspace total remains.
- **REST connector** (still provider-neutral): `marketing_performance` mappings (campaign, cost, counters, declared UTM), composite external ids
  (`idSuffixPaths`), bounded TSV reports (`responseFormat: 'tsv'`, header row, ≤ 10 000 rows,
  ≤ 64 columns, ragged rows rejected), "report not ready" statuses reported as a rate limit with
  the provider's delay (`retryOn`), a `daily` window for APIs that return totals per requested
  period, micro-unit amounts, `YYYYMMDD` dates, provider-fixed page sizes, and a 7-day
  restatement window after a completed ad report scan.
- **OAuth registry.** Provider ids equal catalog preset ids (`^[a-z0-9][a-z0-9-]{0,47}$`).
  Each entry fixes the consent URL, scope, token endpoint and request format; nothing comes from
  the request or a stored configuration. Variables: `<PREFIX>_CLIENT_ID|SECRET|REDIRECT_URI`, plus
  server headers such as `GOOGLE_ADS_DEVELOPER_TOKEN` (required with its client, sent on every
  API call, never stored in a connection). New providers use one generic flow: `/start` takes the
  preset's non-secret `values`, validates them by compiling the preset before consent and carries
  them in the signed state; `/complete` exchanges the code by form POST, then probes and activates
  the preset on `oauth2` like any REST source. `GET /v1/oauth/providers` lists every provider with
  `configured`, `needsPortal` and the input keys (`fields`) the site collects. Refresh may be a
  form POST; a provider that does not rotate refresh tokens (Google) keeps the stored one.
- **Google Analytics setup contract.** Native GA4 uses Google Analytics Data API for report reads
  and the separate Google Analytics Admin API for bounded account/property discovery after
  consent. A Google Cloud project is release-ready only when **both APIs are enabled** and its
  registered redirect URI is the AERA API browser bridge at
  `/v1/oauth/callback/google-analytics` on the production API origin.
- **Presets.** Direct presets `yandex-direct`, `vk-ads`, `google-ads`, `meta-ads` and
  `google-analytics` sit next to the integration-platform routes (`yandex_direct`, `vk_ads`, …)
  of the required-systems audit, which keep working while the AERA applications are not
  registered. A preset with `oauth` and no secret field is OAuth-only: creating it with a key
  answers `409 OAUTH_REQUIRED`. Where a self-serve token exists (Yandex Direct, Meta system user)
  the key preset is the fallback. "Any system with a webhook" stays the `generic_webhook` entry.

## Consequences

- Ad cabinets connect without using a business slot; owners see spend, cost per lead, CAC and
  ROMI, with per-campaign return only where links carry the campaign id.
- Each OAuth application must be registered by AERA (Yandex ID with Direct API access, VK Ads
  API access, Google Cloud with the Google Ads developer token). Native Google Analytics 4 also
  requires **both** Google Analytics Data API and Google Analytics Admin API enabled in the same
  Google Cloud project: Data API powers sync, while Admin API powers post-consent property
  discovery. Missing either API means the GA4 provider is not production-ready even when OAuth
  client credentials are present. Until provider prerequisites are satisfied, the provider must
  remain operationally treated as `configured: false`.
- Systems whose official API could not be verified, or that offer no API, are not in the
  catalog; the generic webhook entry and integration platforms remain the path for them.
