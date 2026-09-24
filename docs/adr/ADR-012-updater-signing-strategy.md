# ADR-012: Code signing and updater strategy

- Status: Accepted
- Date: 2026-09-24

## Context

Windows SmartScreen and enterprise policies require signed binaries. Signing keys are high-value secrets.

## Decision

- `desktop-windows-build.yml` builds **unsigned development** NSIS installers as CI artifacts, labelled `aera-windows-unsigned-<sha>`.
- `release-windows.yml` runs on version tags. A gate job **fails if signing secrets are missing**, so an unsigned artifact can never become a production release.
- The certificate exists only as GitHub Actions secrets (`WINDOWS_CERTIFICATE`, `WINDOWS_CERTIFICATE_PASSWORD`). It is imported into the runner's user store, used through `certificateThumbprint` with SHA-256 and an RFC 3161 timestamp, and removed afterwards. Signatures are verified with `Get-AuthenticodeSignature`.
- The repo ignores `*.pfx`, `*.p12`, `*.key` and `*.pem`. Private keys are never committed.
- The Tauri updater (a signed update manifest with a separate minisign key held as a CI secret) is introduced with the first public release.

## Consequences

- A new certificate may still trigger SmartScreen reputation warnings; reputation builds over consistent releases.
