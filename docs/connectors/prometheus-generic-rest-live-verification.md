# Live verification: Prometheus via Generic REST observability

Date: 2026-09-28

Scope: verify AERA's existing Generic REST observability path against a real external API. This does
**not** promote the planned native Prometheus connector to production.

External source:

- Base URL: `https://prometheus.demo.prometheus.io`
- Connection probe: `GET /api/v1/status/buildinfo`
- Data resource: `GET /api/v1/query?query=up`
- Authentication: none
- Canonical entity: `operational_signal`

AERA mapping used:

- response root: `data.result`
- external id: `metric.instance`
- occurred at: `value[0]`
- kind: fixed `metric`
- signal key: fixed `prometheus.up`
- unit: fixed `ratio`
- value: `value[1]`
- service: `metric.job`
- environment: `metric.env`

## Result

PASS for the Generic REST observability path:

- egress/probe reached the external API over HTTPS;
- connection probe returned HTTP 200 and `code=OK`;
- connector `testConnection` returned `ok=true`;
- sample returned 11 live Prometheus series;
- mapping validation returned `valid=true` with zero issues;
- derived capabilities included `operationalSignals=true`, polling, historical sync and incremental sync;
- connector sync returned 11 events, `hasMore=false`, no warnings;
- a live external event normalized to canonical `operational_signal`;
- the normalized sample had `signalKey=prometheus.up`, `unit=ratio`, `value=1`.

The verification was executed through AERA's connector code, not by treating a standalone curl
response as connector evidence.

## Production status

- Generic REST connector: remains **beta**. This run proves compatibility with one real public
  Prometheus HTTP API instance, not universal compatibility with arbitrary REST APIs.
- Native Prometheus connector: **planned**, not implemented, not connectable.
- Native Grafana connector: **planned**, not implemented, not connectable.
- No production claim is made for a provider-specific Prometheus/Grafana adapter.

The temporary executable check lives under ignored `.local/` during development and is not part of
the repository source of truth. This document is the durable verification record.
