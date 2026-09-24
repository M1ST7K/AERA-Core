# ADR-013: Universal REST Connector v1

- Status: Accepted
- Date: 2026-09-24

## Context

v0.1 must connect a real external business system without shipping named CRM connectors.
Users supply a Base URL, so outbound HTTP is an SSRF surface.

## Decision

- One provider-agnostic connector (`@aera/connector-rest`, key `rest-api`) described by the user:
  display name, HTTPS base URL, Bearer / API-key header / Basic auth, GET resources, pagination,
  field maps and status maps.
- Capabilities are derived from the mapped resources, not from a vendor name.
- Egress is default-deny: HTTPS to public unicast only. Loopback, link-local, RFC1918, metadata
  hostnames and non-HTTPS schemes are blocked unless an operator allowlists an exact `host:port`.
  DNS is resolved at connect time; redirects stay same-origin; body and timeout are bounded.
- Secrets are accepted only for the probe/activate request, encrypted in `CredentialVault`, and
  never returned to the desktop. The desktop does not call the provider.
- Mapping profiles are versioned and append-only. A change that alters historical semantics shows
  impact, requires confirmation, and enqueues bounded reprocessing.

## Consequences

- Unsupported/private systems can be connected in v0.1 without core CRM-specific logic.
- Official named connectors remain future work and must not be faked in the UI.
- Tests in `@aera/connector-rest` and the connector testkit cover SSRF denials, mapping validation
  and two-source revenue separation.
