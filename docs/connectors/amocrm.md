# amoCRM connector

Key `amocrm`, package `@aera/connector-amocrm`. Decision record: [ADR-015](../adr/ADR-015-amocrm-connector.md).

## Connecting an account

1. In amoCRM: **Настройки → Интеграции → Создать интеграцию → Частная интеграция**. Grant read
   access, open the **Ключи** tab and generate a long-lived token (choose an expiry; the token is
   shown once).
2. In AERA, call `POST /v1/workspaces/{id}/sources/amocrm/test` with
   `{ "address": "https://acme.amocrm.ru", "accessToken": "…" }`. The response lists pipelines and
   the suggested meaning of every stage.
3. Activate with `POST /v1/workspaces/{id}/sources/amocrm` and the same body, optionally
   `displayName` and `statusMap` overrides such as `{ "3456:7890": "committed" }`. An initial sync
   job is queued.

The token is sent only to the server, sealed in the credential vault and never returned.

## What is read

| amoCRM          | AERA           | Fields kept                                                                                                             |
| --------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Users           | `staff_member` | id, name (needed to break signals down by manager)                                                                      |
| Contacts        | `customer`     | id, created/updated time, responsible user — no name, phone or e-mail                                                   |
| Deals (`leads`) | `opportunity`  | id, `pipeline:status`, price + account currency, main contact, responsible, created/updated/closed time, loss reason id |

Deal names, notes, tags and custom field values are not stored.

## Errors

| Situation                                    | Code                   |
| -------------------------------------------- | ---------------------- |
| Token missing or not accepted                | `AUTH_INVALID`         |
| Token `exp` in the past (no request is sent) | `AUTH_EXPIRED`         |
| Unexpired token rejected (integration off)   | `AUTH_REVOKED`         |
| HTTP 403                                     | `AUTH_SCOPE_MISSING`   |
| HTTP 402 (account not paid), 5xx, network    | `PROVIDER_UNAVAILABLE` |
| HTTP 429                                     | `RATE_LIMITED`         |

## Limits

- Polling only; amoCRM webhooks carry no signature and are not accepted.
- Stage history, tasks, calls and companies are not read yet.
- A won deal is a completed outcome, never verified paid revenue (ADR-008).
