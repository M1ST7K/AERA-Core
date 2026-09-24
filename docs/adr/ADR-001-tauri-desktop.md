# ADR-001: Tauri 2 desktop shell for Windows

- Status: Accepted
- Date: 2026-09-24

## Context

AERA ships as a Windows desktop application (blueprint §6–§8). Candidates were Electron, Tauri 2 and a native .NET client.

## Decision

- **Tauri 2** with a React + Vite frontend (`apps/desktop`), NSIS installer (`bundle.targets = ["nsis"]`, per-user install, WebView2 bootstrapper).
- The Rust layer is thin: the only custom commands are `session_load` / `session_save` /
  `session_clear`, which persist the **AERA refresh token** in Windows Credential Manager
  (`windows-sys` CredRead/Write/Delete). Non-Windows builds no-op the store. Capabilities:
  `core:app:allow-version` plus those three commands. No filesystem, shell, HTTP plugin, or
  provider-secret APIs.
- A strict CSP restricts `connect-src` to the AERA API; `freezePrototype` is on.
- Minimum window size is 1180×720; Russian UI strings come from message keys (`@aera/ui`).
- The desktop never talks to provider APIs and never holds provider credentials. It only calls
  the AERA API (`@aera/api-client`). The access token stays in process memory; the refresh token
  is memory + OS credential store, never `localStorage`.

## Consequences

- Installer size and memory are far below Electron's. The WebView2 runtime is a Windows dependency, handled by the bootstrapper.
- Business logic cannot leak into the client: ESLint forbids `apps/desktop` and `@aera/ui` from importing engine packages (ingestion, metrics, identity, attribution, data-quality, insights, semantic-layer, db, integration-runtime).
- Later phases add deep-link login and the updater (see ADR-012).
