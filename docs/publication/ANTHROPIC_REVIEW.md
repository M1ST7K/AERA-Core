# Anthropic / Claude directory — AERA remote connector review

Date: 2026-11-05. **Draft; no external submission.**

## Listing fields (proposed; check against actual portal)
Name: **AERA**
Tagline: **Trusted metrics from your connected business**
Description: **Read business metrics, compare periods, inspect your CRM funnel and explain AERA signals for the workspace you authorize. Read-only; no CRM mutations, payments or raw customer exports. Data freshness and limitations are reported.**
Categories: Productivity, Analytics (portal taxonomy must be verified)
Server: `https://api.aera-platform.ru/v1/mcp` — one shared backend, public HTTPS, Streamable HTTP.
Documentation: proposed Website public information page `https://aera-platform.ru/en/ai-assistants` (NOT live until Website deploy); temporary source docs: `docs/mcp-clients.md`.
Privacy: https://aera-platform.ru/privacy
Support: https://aera-platform.ru/contacts / support@aera-platform.ru
Tools: `get_metrics`, `get_funnel`, `get_signals`, `ask_aera` — all title + readOnlyHint=true, destructiveHint=false. No UI resources; no carousel/screenshots claimed.
Authentication: OAuth2/OAuth2.1 authorization-code + PKCE S256, DCR; owner/admin approves scopes and workspace, revocable grant. For Claude published identity/CIMD mode, verify compatibility in Claude as a separate live scenario; don't claim CIMD supported by AERA AS.
Use cases: 30-day revenue with freshness, CRM stage funnel, 14-day signals, bounded natural-language question.

## Submission checklist
1. Check current Claude developer portal eligibility, owner/admin directory permissions, verified publisher/hostname; **do not submit**.
2. Confirm OAuth, metadata discovery, remote MCP HTTP protocol both current/legacy and each tool from Claude hosted connector (not merely curl), with public reachability and certificates.
3. Provision isolated populated **synthetic reviewer tenant**; enter credentials only in portal, never in source, issues or Obsidian; no MFA/SMS/email verification during review.
4. Review privacy data flow from Russian-hosted AERA to a US or other cross-border model platform; confirm legal basis, user notice and permitted handling (including healthcare/finance policy) with qualified counsel. Tools do not constitute medical, financial or legal advice.
5. Give official use cases, user requirements, category, support contact, icon, review steps; include external-link origins only if the server implements `ui/open-link` (currently none).
6. Test error handling, prompt injection and PII defaults, consent denial, token expiration/rotation, grant revocation, tenant boundary and missing-source uncertainty.
7. Save review evidence and video/screenshots where supported. No fake test results.
8. Only after distinct Core and Website release gates and explicit owner confirmation, submit to Anthropic. Publishing may require a second explicit owner decision.

Official: https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy
Portal documentation: https://claude.com/resources/articles/build-plugins-for-claude
