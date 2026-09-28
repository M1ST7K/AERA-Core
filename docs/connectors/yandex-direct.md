# Yandex Direct connector

Status: **beta**, live verification required before production promotion.

The connector reads daily campaign and network performance from Yandex Direct Reports API v501.
It is read-only and is registered as an auxiliary advertising source, so it does not consume a
business-system slot.

## Server configuration

Register this exact callback URL in the Yandex OAuth application and configure the API and worker:

```dotenv
AERA_YANDEX_DIRECT_CLIENT_ID=<application id>
AERA_YANDEX_DIRECT_CLIENT_SECRET=<application secret>
AERA_YANDEX_DIRECT_REDIRECT_URI=https://<api-host>/v1/integrations/oauth/yandex_direct/callback
```

The OAuth application requires the `direct:api` scope. Client credentials stay on the server and
are never returned to the desktop application. The authorization request includes an opaque,
single-use `state`; the platform rejects replayed callbacks.

## Data and semantics

The connector requests `CUSTOM_REPORT` rows grouped by `Date`, `CampaignId`, and
`AdNetworkType`, with `Cost`, `Clicks`, `Impressions`, `Conversions`, and `Revenue`. It explicitly
requests major currency units (`returnMoneyInMicros: false`) and converts them to integer minor
units during normalization.

Normalized rows use the canonical `ad_performance` type. `Revenue` becomes provider conversion
value and never becomes verified paid revenue. AERA's `roas` uses deterministically attributed,
verified paid revenue from payment sources divided by ad spend. Currency mismatch produces
`CURRENCY_CONVERSION_REQUIRED`; it never becomes zero.

Initial sync starts at the workspace history boundary. Incremental sync re-reads a bounded seven
day window so late provider corrections create new snapshot versions and can be reconciled. The
worker follows provider retry hints for queued reports and rate limits.

## Current limitations

- Agency tokens require selecting a managed advertiser. The account-selection UI is not yet
  implemented, so such a token is rejected before connection activation.
- The adapter remains beta until OAuth, report pagination, refresh rotation, and reconciliation are
  exercised against an approved Yandex Direct account or official sandbox and the evidence is
  recorded.
- PKCE is supported by Yandex OAuth but is not represented by the current shared connector OAuth
  contract. The server-side confidential-client flow still uses one-time state and a client secret.

## Live verification checklist

1. Connect an approved non-agency advertiser account and confirm the granted `direct:api` scope.
2. Run initial sync over a period with spend and conversion data.
3. Confirm pagination and queued-report retry behavior on a report large enough to require them.
4. Refresh the access token and confirm the rotated token remains server-only.
5. Modify or wait for a late report correction, run reconciliation, and verify snapshot replacement.
6. Compare spend, clicks, impressions, and conversion value with the provider UI for the same
   timezone, VAT, discount, and date range.
7. Record account type, API version, date, evidence, and any blocked cases; only then consider
   promoting the catalog entry from beta.
