# Runbook: AERA REST self-test

AERA exposes a public synthetic endpoint for exercising the Universal REST wizard end to end.
It contains only generated records and never reads tenant data, credentials or production entities.

## Connection

- Display name: `AERA Self Test`
- Base URL: `https://<VERIFIED_AERA_API_DOMAIN>/v1`
- Auth: Bearer token
- Token: any non-empty synthetic value, for example `aera-self-test`
- Test path: `/self-test/orders`

A successful connection test should report HTTP 200.

## Resource

Configure one resource:

- AERA entity: Order
- Resource path: `/self-test/orders`
- Response root: `items`
- Pagination: none
- Page size: 50
- External ID: `id`
- Created at: `created_at`
- Updated at: `updated_at`

The sample contains eight generated orders.

## Mapping

Map:

- Expected amount: `amount`
- Amount unit: major
- Currency: field `currency`
- Status: `status`

Map native statuses one-to-one:

- `created` -> Created
- `committed` -> Committed
- `completed` -> Completed
- `cancelled` -> Cancelled

No customer relation is required for the smoke test.

## Expected result

Validation should have no errors. Activation should enqueue the initial sync.
The sync should fetch and normalize eight records, and the dashboard should expose expected-revenue
and outcome metrics from the synthetic orders.

This endpoint is intentionally not a demo tenant and not a production data source. It exists only
to verify the REST connector, mapping, durable sync and dashboard pipeline.

If the desktop reports that the server does not support the connection wizard, deploy the backend
commit that contains this endpoint before retrying.

## Technical observability self-test

The same API exposes a synthetic payment-latency series at
`/self-test/operational-signals`. Configure a second REST resource:

- AERA entity: Technical signal
- Resource path: `/self-test/operational-signals`
- Response root: `items`
- External ID: `id`
- Created at: `started_at`
- Signal kind: Metric
- Signal key: `payment_api_latency`
- Unit: Milliseconds
- Value: `value`
- Baseline: `baseline`
- Relative change: `change_ratio`
- Service: `service`
- Environment: `environment`
- Severity: `severity`
- Ended at: `ended_at`

The sample contains three fictional observations. After sync, an investigation whose business
period overlaps these records includes them as low-confidence temporal evidence. The product must
not present this time-window match as a proven cause.
