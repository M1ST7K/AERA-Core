# GA4 PR #74 post-merge hardening

PR #74 was merged before its final Codex review completed. The late review findings are release blockers for the native Google Analytics flow and are addressed by follow-up PR #77.

The hardening covers connector-bound Admin API discovery, deterministic property dedupe, Data + Admin API deployment prerequisites, retry-safe OAuth discovery, selection claim/finalize semantics, generic OAuth client completion, Rust formatting, localized Desktop copy, status rate limiting, request-timeout decoupling, callback query-log protection, retryable pre-exchange failures, redirect URI alignment, distinct property connection names, browser noopener behavior, and active-workspace cancellation.

Production restart remains prohibited until the exact PR #77 head passes review and the full isolated deployment gate, followed by the same gate on merged `main`.
