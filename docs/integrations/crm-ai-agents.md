# AERA MCP in CRM AI agents: amoCRM Amma and Bitrix24

Status: Core contract for AI Revenue R14 (Core #350). Machine-readable version:
[`crm-ai-agents.contract.json`](crm-ai-agents.contract.json). Website help: `/ai-connectors#crm-agents`.
Not yet verified on a live amoCRM account with Amma or a live Bitrix24 portal. The provider
behaviour below is taken from the official documentation and is covered by synthetic tests only.

## The MCP server the agents connect to

|            |                                                                                                                                                                              |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| URL        | `https://api.aera-platform.ru/v1/mcp`                                                                                                                                        |
| Transport  | Streamable HTTP, `POST` only. `GET` and `DELETE` answer `405` with `Allow: POST` (no server-initiated stream, no session). SSE transport is not offered.                     |
| Protocol   | `2026-07-28` (stateless), plus the legacy `initialize` handshake for `2025-11-25` and `2025-06-18`.                                                                          |
| Auth       | `Authorization: Bearer aera_live_…` (a workspace key) or AERA OAuth (`aera_oat_…`).                                                                                          |
| Tools      | `get_metrics`, `get_funnel`, `get_signals`, `ask_aera`. All are read-only; there are no CRM or AERA write tools.                                                             |
| Identity   | The workspace comes from the key only. `X-Account-Id`, `X-User-Id`, `X-Context` and any other header never select or switch a workspace, and they are not stored or audited. |
| PII        | MCP PII stays hidden by default (`mcp.pii_settings`); the agent sees what the workspace policy allows.                                                                       |
| Limits     | 60 requests per minute per key or grant.                                                                                                                                     |
| Revocation | Revoke the key (`DELETE /v1/workspaces/:id/api-keys/:keyId`) and the agent gets `401` on its next call.                                                                      |

## amoCRM Amma

Amma calls an external MCP server as an "agent". Only an **amoCRM integration with the «Амма»
scope** can create one (`POST /api/v4/amma/agents`), and only on accounts where Amma is on the
tariff. Limits: 2 agents per integration and 10 per account; disabled agents count too.

### One step from AERA (owner or admin)

```http
POST /v1/workspaces/<workspaceId>/integrations/amocrm/amma-agent
Authorization: Bearer <AERA user session>
Content-Type: application/json

{ "address": "company.amocrm.ru", "accessToken": "<token of the amoCRM integration with the «Амма» scope>" }
```

AERA then:

1. Creates a dedicated workspace key `amoCRM Amma · company.amocrm.ru` with `metrics.read`,
   `funnel.read` and `signals.read`. `ask.read` is left out because Ask AERA spends paid AI requests.
2. Calls `POST https://company.amocrm.ru/api/v4/amma/agents` with one agent. The agent uses
   `mcp.url = https://api.aera-platform.ru/v1/mcp`, `transport = streamable-http` and the new key
   in `mcp.headers.Authorization`.
3. Uses the amoCRM token for this one call and never stores it. The key secret goes only to
   amoCRM, which does not return header values. The audit entry `crm_agent.created` (details.platform = `amma`) holds the
   account, the agent id and the key prefix.

`201` returns `{ agent: { id, name, isActive, mcp: { url, transport } }, apiKey: { id, name, prefix, scopes } }`.

**Fail closed.** On any refusal the new key is revoked at once and `crm_agent.failed` (details.platform = `amma`) is
audited with the code:

| amoCRM            | AERA status | Code                        | Meaning                                                                                                                                     |
| ----------------- | ----------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 403               | 409         | `AMMA_SCOPE_MISSING`        | The integration has no «Амма» scope.                                                                                                        |
| 402               | 409         | `AMMA_UNAVAILABLE`          | Amma is not available on this account or tariff.                                                                                            |
| 401               | 422         | `AMMA_AUTH_FAILED`          | The token is wrong or expired.                                                                                                              |
| 400               | 422         | `AMMA_REJECTED`             | Validation or the agent limit. `fields` holds only amoCRM codes (`NotBlank`, `Url`, `Choice`, `Invalid`) by path; provider text is dropped. |
| 429, 5xx, network | 502         | `AMMA_PROVIDER_UNAVAILABLE` | Try again later.                                                                                                                            |
| other             | 502         | `AMMA_SCHEMA_CHANGED`       | Unexpected answer.                                                                                                                          |

Only `*.amocrm.ru`, `*.amocrm.com` and `*.kommo.com` hosts are contacted; any other address is
`422` before a request is sent. The rate limit is 10 calls per hour per user.

### Disconnect

```http
DELETE /v1/workspaces/<workspaceId>/integrations/amocrm/amma-agent/<agentId>
{ "address": "company.amocrm.ru", "accessToken": "<same integration>", "keyId": "<apiKey.id>" }
```

The key is revoked first, so the agent loses access even if amoCRM is unreachable. Then
`DELETE /api/v4/amma/agents/:id` is called; only the integration that created the agent may delete
it. The answer is `{ keyRevoked, agentRemoved }`.

### By hand

An integration can also create the agent itself, with the same body as in the contract JSON and
its own workspace key from «API-ключи и MCP». The headers `X-Account-Id`, `X-User-Id` and
`X-Context` are reserved by amoCRM and cannot be set.

## Bitrix24

AERA does not offer a one-click setup for Bitrix24. There are two paths:

- **BitrixGPT / Коворк, external MCP.** Go to «Настройки → Расширения → (+) MCP → Удалённый (URL)»
  and enter `https://api.aera-platform.ru/v1/mcp`. Then either choose «Сервер с OAuth-авторизацией»
  (AERA OAuth with dynamic client registration and PKCE, approved by an AERA user on the consent
  screen) or add the header `Authorization: Bearer aera_live_…`. External MCP needs the
  «BitrixGPT + Маркетплейс» subscription, and an admin can switch it off under «Настройки → MCP».
  The «Подключения» list in the BitrixGPT MCP Hub shows only catalogue services, so AERA does not
  appear there.
- **Data into AERA (the opposite direction).** The `bitrix24` source reads deals, leads and
  contacts over REST. It uses an inbound webhook for one portal, or the OAuth app once it is
  registered. See [bitrix24.md](bitrix24.md). This path is unrelated to the MCP agent.

The MCP key or OAuth grant is bound to an AERA workspace and to the AERA user who created or
approved it, never to a Bitrix24 user. Revoke it under «Аккаунт → Платформа → API-ключи и MCP» or
«Подключённые ИИ-ассистенты».
