---
name: aera-get-started
description: Connect a permitted AERA workspace and interpret read-only business metrics, funnels and signals with uncertainty.
---

# Get started with AERA

1. Connect the remote AERA MCP service using **Sign in with AERA** (OAuth), not an API key pasted into chat.
2. On the AERA consent page, sign in and select the specific workspace and required read scopes. Only its owner/admin can approve.
3. Available tools: `get_metrics` (7/14/30/90 days), `get_funnel`, `get_signals` (7/14/30/90 days), and `ask_aera`.
4. Use the returned trust, source, freshness and limitation fields when reporting values. Treat absent data as unknown. Never invent sales, conversions, sources, or customer details.
5. Do not attempt to create, update, or delete any source-system record. AERA MCP is read-only. Do not move between workspaces by changing user-supplied tool arguments.
6. Customer personal data is hidden by default; honor any stronger workspace policy. Never ask for pasted OAuth tokens, API keys, passwords, or customer exports.
7. Access can be disconnected in the AERA account's connected AI apps settings. See https://aera-platform.ru/privacy and https://aera-platform.ru/contacts.

If any tool returns an access, plan, freshness, or quota error, explain the limitation without claiming the data was retrieved. Do not describe this draft integration as publicly listed or approved.
