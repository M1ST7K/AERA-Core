# AERA ChatGPT plugin — source package (private until approved)

Source package for OpenAI Plugins review. The **directory submission has not happened**; the package is not proof that the hosted MCP endpoint or OAuth flow is production-ready.

- Root: `plugin.json` and `mcp.json` (portable Agent Plugins format).
- One remote Streamable HTTP server at `https://api.aera-platform.ru/v1/mcp`.
- Dynamic client registration + OAuth2 PKCE. No secrets are stored in the package.
- Four read-only tools: `get_metrics`, `get_funnel`, `get_signals`, `ask_aera`.
- Include `assets/aera-icon.svg`. No app UI or screenshots are claimed.
- Package just this folder's contents into ZIP only **after** the release gate is accepted. Do not add hooks or `.app.json`.

## Reviewer preparation still required

Read `../../../docs/publication/OPENAI_REVIEW.md`. Record a real walkthrough video and privately enter a reviewer account with representative synthetic data in the submission portal. Provide actual test outputs and verified domain challenge on the live host. Do not put credentials, private business data, or tokens into GitHub.

Official guidance: https://developers.openai.com/plugins/deploy/submission
