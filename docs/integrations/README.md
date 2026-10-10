# Integration catalog

The runtime integration catalog is defined by `PRESETS` in
`packages/connector-presets/src/index.ts` and exposed to clients by
`GET /v1/connector-presets`. It is the source of truth for what AERA can currently connect.

`catalog.json` is a **legacy static snapshot** kept for historical/documentation compatibility. It
must not be used to decide whether an integration exists, whether it is production-connectable, or
which connection method is supported. The runtime catalog can grow independently of this snapshot.

For the 2026-10-10 required-systems review, including intentionally excluded providers and the reason
for each exclusion, see `required-systems-audit-2026-10-10.md`.

The public website maintains a presentation copy of the runtime list in the AERA-Website repository;
product activation always goes through the runtime preset API, not through the static website list.
