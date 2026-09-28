# Privacy and retention

AERA minimizes personal and provider data by design. This document defines the product boundary for PII, retention and owner-controlled data operations.

## PII boundary

Canonical records may contain deterministic identifiers that are required for identity resolution, such as hashed or normalized identifiers exposed through the canonical identifier model. Canonical `attributes` must remain sanitized variable fields such as labels, UTM parameters and click identifiers; free-text notes and arbitrary provider payloads do not belong there.

Raw provider payload bodies are not stored in relational tables. The ingestion envelope stores metadata plus a payload reference/hash. Connector credentials are stored only as encrypted ciphertext in the credential vault and are never returned by the privacy export or desktop API.

Audit entries must not contain credentials, provider payloads or free-text PII.

## Retention policy

Each workspace has independent retention periods for:

- raw ingestion envelope metadata;
- normalized canonical business records;
- operational signals.

Allowed retention values are 30, 90, 180, 365, 730, 1095 and 2555 days. Defaults are 90 days for raw envelopes, 365 days for canonical business records and 90 days for operational signals.

The production worker applies retention at startup and then every six hours. A destructive retention run is recorded in the immutable audit log when rows were deleted. Record identifiers and Business Graph edges are removed through database cascade when their canonical records expire.

## Privacy export

Workspace owners can request a JSON export. The export contains workspace metadata, sanitized connection metadata, canonical records with their canonical identifiers/attributes, and the workspace audit trail.

It explicitly excludes connector credentials, OAuth tokens, raw payload bodies, payload references and provider-secret configuration. Requesting an export is itself audited.

## Provider-data deletion

Workspace owners can explicitly delete provider-derived data with a confirmation step. The operation removes connections and credentials, mappings, sync jobs/cursors, raw envelopes, canonical records and identifiers, Business Graph edges, investigations, active alert instances, data-quality issues, metric facts, OAuth transactions and source-authority data.

The workspace itself, memberships, saved dashboard layout, retention policy, alert-rule configuration and audit log are preserved. Removing the connections also stops future synchronization because there is no remaining source or credential to schedule.

The deletion event is appended to the audit log after the destructive transaction so evidence of the operation remains available.

## Account disable vs data deletion

Disabling a user account revokes access and active sessions. It is intentionally separate from workspace data deletion. This prevents an authentication lifecycle action from silently destroying shared business data.

These controls are product-level retention and privacy mechanisms; deployment operators remain responsible for applying any additional legal, contractual or backup-retention requirements that apply to their environment.
