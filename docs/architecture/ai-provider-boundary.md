# AI provider boundary

AERA keeps business truth deterministic. The semantic planner, metric registry, analytics query, data-quality rules and investigations remain the source of facts. The `@aera/ai` package is an optional narrative layer over that evidence.

## Boundary

The provider receives only a bounded `GroundedNarrativeInput` produced after semantic planning. It does not receive:

- the raw user question;
- provider payloads or arbitrary canonical-record fields;
- credentials, OAuth tokens or connector secrets;
- customer names, emails or other PII;
- SQL or permission to execute queries.

The prompt is versioned by `GROUNDED_NARRATIVE_PROMPT_VERSION`. Rows are capped at 20, daily series at 31 points and investigation hypotheses at 5.

## Routing and budgets

`AiGateway` routes each task to an explicitly configured provider/model. Each route declares a maximum output-token budget and maximum cost. The workspace/day policy additionally limits calls, total cost and output tokens per call. Usage is recorded through the `AiUsageLedger` interface.

Provider errors, missing routes/providers and budget failures are normalized by `AiGatewayError`. Ask AERA treats narrative generation as optional: failure adds `AI_NARRATIVE_UNAVAILABLE` but preserves the deterministic answer, evidence and citations.

## Safety invariant

AI text never creates or changes a metric, availability state, investigation hypothesis, alert or provenance record. It may only explain the structured evidence already produced by AERA. Prompt-injection text in a user question is therefore not serialized into the provider prompt.

## Production integration

Providers and durable usage-ledger implementations are server-side composition dependencies. AERA must not ship provider credentials to the desktop bundle. Enabling a real external model does not change the semantic planner or widen the data boundary.
