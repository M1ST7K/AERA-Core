# Integration catalog

The production integration catalog is defined by PRESETS in
`packages/connector-presets/src/index.ts` and exposed through
`GET /v1/connector-presets`. This runtime contract, not historical
generated inventories, determines which provider connections exist and
which connection method is supported.

Provider onboarding, first-read and activation need actual provider evidence.
A declared preset or configured credential does not prove that an integration
is currently connected or working. Check the current AERA-Core project notes
and provider-specific contracts before changing an integration.

The Website maintains an independent presentation copy. Activation remains
authoritative in Core and must never depend on an outdated static catalog.
