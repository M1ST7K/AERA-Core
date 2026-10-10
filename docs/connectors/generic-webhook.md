# Generic Webhook connector

Any system that can send HTTP requests can feed AERA using the **AERA Generic Event** format.
Capabilities are declared when the endpoint is configured (which entity types the system will
send). They are never inferred from the sender. Select only the entity types the sender actually
produces; this selection controls which AERA metrics consider the source eligible.

## Endpoint

```
POST https://<api>/v1/webhooks/{workspaceId}/{connectionId}
Content-Type: application/json
x-aera-timestamp: <unix seconds>
x-aera-signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
```

- Sources created for an integration platform (Albato, Make, Zapier — see ADR-016) are verified
  by a shared token instead: send `X-AERA-Token: <secret>` (or `Authorization: Bearer <secret>`)
  and no signature headers. The token is shown once when the source is created.
- Requests older or newer than **300 seconds** are rejected (replay protection).
- The signature covers the raw bytes of the body. Do not re-serialize the body after signing.
- Responses: `200 {"accepted": n, "duplicates": m}`, `401` for an invalid signature, `404` for
  an unknown connection.
- Re-sending the same `event_id` is safe; it counts as a duplicate and changes nothing.

## Body

A single event or an array of events:

```json
{
  "event_id": "evt_000123",
  "occurred_at": "2026-09-20T10:15:00Z",
  "entity_type": "payment",
  "operation": "created",
  "external_id": "PAY-9001",
  "fields": {
    "amount_minor": 8200000,
    "currency": "RUB",
    "confirmed": true,
    "outcome_type": "order",
    "outcome_id": "ORD-551",
    "customer_id": "C-17"
  }
}
```

| Field         | Rules                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------ |
| `event_id`    | Unique per event; used for idempotency.                                                    |
| `occurred_at` | ISO-8601 business time. Older events never overwrite newer state.                          |
| `entity_type` | `customer`, `lead`, `opportunity`, `booking`, `order`, `payment`, `marketing_performance` |
| `operation`   | `created`, `updated`, `deleted`                                                            |
| `external_id` | Stable id of the record in the sending system.                                             |

### Fields by entity type

| Entity                        | Fields                                                                                                                                                                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| customer                      | `label`                                                                                                                                                                                                                                                             |
| lead                          | `status`, `customer_id`, `aera_lead_id`                                                                                                                                                                                                                             |
| opportunity / booking / order | `status`, `amount_minor` + `currency` (expected value), `customer_id`, `lead_id`, `aera_lead_id`                                                                                                                                                                    |
| payment                       | `amount_minor`, `currency`, `confirmed` (only `true` counts as verified), `direction` (`incoming` or `refund`), `outcome_type`, `outcome_id`, `customer_id`                                                                                                         |
| marketing_performance         | optional `event_type`; `period_start`, `period_end`, `campaign_id`, `campaign_name`, `ad_group_id`, `ad_id`, `impressions`, `clicks`, `spend_minor` + `currency` (or `spend`), `conversions`, `conversion_value_minor` (or `conversion_value`) |

- `marketing_performance` is intentionally broad enough for both aggregate ad reports and discrete
  marketing events. For email/messaging events set `event_type` to a stable value such as
  `email_open`, `email_click`, `subscribed` or `unsubscribed`; do not invent spend fields when the
  source does not provide them.
- Money is an **integer in minor units** (kopecks, cents) in `amount_minor`, `spend_minor` or
  `conversion_value_minor` with an ISO-4217 currency. Senders that cannot convert may send
  `amount`, `spend` or `conversion_value` in major units (`"1234.50"`); AERA converts it by the
  currency's exponent.
- Numeric metrics such as `impressions`, `clicks` and `conversions` may be JSON numbers or plain
  numeric strings. Values outside JavaScript's safe-integer range are ignored rather than rounded.
- For the native **Any system with a webhook** connector, `status` is part of the AERA contract, not
  an arbitrary provider label. Send one of the canonical states supported by the entity type:
  `created`, `qualified`, `committed`, `completed`, `cancelled`, `lost` and, for orders where
  applicable, `refunded`. Integrator presets may provide their own explicit status mapping.
- Pass `aera_lead_id` (generated by the AERA tracking snippet on your forms) to make
  attribution deterministic.

### Advertising example

```json
{
  "event_id": "campaign-42:2026-10-10",
  "occurred_at": "2026-10-10T23:59:59Z",
  "entity_type": "marketing_performance",
  "operation": "updated",
  "external_id": "campaign-42",
  "fields": {
    "period_start": "2026-10-10T00:00:00Z",
    "period_end": "2026-10-10T23:59:59Z",
    "campaign_id": "campaign-42",
    "campaign_name": "Search",
    "impressions": 12000,
    "clicks": 321,
    "spend": "1234.56",
    "currency": "RUB",
    "conversions": 17,
    "conversion_value": "8000.00"
  }
}
```

### Email event example

```json
{
  "event_id": "open-123",
  "occurred_at": "2026-10-10T14:20:00Z",
  "entity_type": "marketing_performance",
  "operation": "created",
  "external_id": "open-123",
  "fields": {
    "event_type": "email_open",
    "campaign_id": "newsletter-42",
    "campaign_name": "October newsletter"
  }
}
```

## Signing example (Node)

```js
import { createHmac } from 'node:crypto'
const ts = Math.floor(Date.now() / 1000).toString()
const signature = 'v1=' + createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')
```
