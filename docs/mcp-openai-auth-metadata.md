# OpenAI tool-level OAuth metadata compatibility

AERA's four authenticated MCP tools advertise the same read-only OAuth scope in both their top-level `securitySchemes` and the SDK-compatible `_meta.securitySchemes`. This is a metadata-only compatibility repair; authorization still happens exclusively in Core on every tool call based on the effective OAuth grant or existing workspace API key. It does not enable anonymous access, change any scope, or alter a workspace.

Reason: OpenAI plugin authentication documentation illustrates tool registration with `_meta.securitySchemes`, while a direct tool description can expose top-level `securitySchemes`. Keeping both prevents an OAuth linking/permission display regression while clients migrate.

Official reference: https://developers.openai.com/plugins/build/auth (Triggering authentication UI). Actual ChatGPT link behavior, insufficient-scope reauthorization and portal scan **still require live client acceptance**; this metadata change by itself is not successful OAuth end-to-end evidence.

Do not deploy automatically: use the independent Core release TZ https://github.com/M1ST7K/AERA-Core/issues/338, with exact SHA/rollback/tenant evidence. Public directory applications require separate owner permission.
