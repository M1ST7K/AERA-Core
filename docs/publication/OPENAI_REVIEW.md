# OpenAI Plugins Directory — AERA review dossier

Date: 2026-11-05. **State: draft / not submitted / not deployed.**

## Evidence-based listing
- Display: AERA; developer identity: AERA (business/individual verification **pending**).
- Business analytics from a connected, authorized AERA workspace only.
- Public web: https://aera-platform.ru
- MCP: https://api.aera-platform.ru/v1/mcp
- Privacy: https://aera-platform.ru/privacy
- Terms: https://aera-platform.ru/terms
- Support: https://aera-platform.ru/contacts ; email support@aera-platform.ru
- No payments, CRM writes, raw customer export, cross-workspace reads or hosted app UI.
- Source package: `distribution/chatgpt/aera/` (5 positive and 3 negative *proposed* scenarios; **not yet executed with a reviewer account**).

## Portal and reviewer inputs (never commit credentials)
1. Complete OpenAI organization / publisher identity verification; confirm directory country availability and applicable laws.
2. Verify MCP hostname by serving the **exact** portal-provided `/.well-known/openai-apps-challenge` plain-text token. No token has been issued or hosted as part of this PR. Confirm domain ownership.
3. With MCP: upload ZIP, configure OAuth DCR and `resource`, connect, consent in AERA, scan tools and resolve scanner errors. An unsupported `api_key` connection is not an acceptable public workaround.
4. Provide a **dedicated synthetic-data reviewer workspace** with owner/admin user, verified email, password, permissions and enough 7/14/30-day metrics/funnel/signals, and Ask AERA quota. Reviewer account must not require MFA/SMS/email magic-link/device approval; isolate and expire it after review. Credentials only through secure portal.
5. Run all five positive and three negative scenarios in ChatGPT; record actual tool inputs/outputs, expected vs observed, and error cases (unauthorized, expired token, revoked grant). Do not claim success from unit tests.
6. Record a reviewer-accessible video of the actual OAuth sign-in, workspace/scope selection, 4 tool calls and revoke; host its actual URL privately in the portal. **No recording URL yet.**
7. Verify HTTPS/TLS, GET/POST discovery, transport, OAuth PKCE, rotation/replay, signed-in website consent, PII policy, tenant isolation, data processing disclosure, external third-party sharing, rate limits, errors, latency and availability from the real live deployment. No production deploy until separate Core/Website release acceptances.
8. Save the completed draft but **do not click Submit for review or Publish without explicit owner confirmation**.

## Reviewer QA log
| Check | State | Evidence |
|---|---|---|
| Package JSON/paths | Source prepared; validation pending | Core PR |
| Backend compatibility | PR code + unit tests written; execution pending | Core PR |
| OAuth + web consent | Existing source flow reviewed; live test pending | AERA-Core / AERA-Website |
| User data, legal, DPA | External legal sign-off pending | Website legal #81 |
| Reviewer account and populated data | Not provisioned | Secure portal only |
| Recorded demo | Not recorded | — |
| Tool scan / portal preflight | Not run | — |
| Public submission | Forbidden until owner approval | — |

Official: https://developers.openai.com/plugins/deploy/submission ; https://developers.openai.com/plugins/deploy/app-review
