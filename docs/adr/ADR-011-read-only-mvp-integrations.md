# ADR-011: Read-only integrations in the MVP

- Status: Accepted
- Date: 2026-09-24

## Context

Writing to a customer's CRM or ERP is high-risk and not needed to prove value.

## Decision

- Every connector declares `writeBack: { createTask: false, updateEntity: false, createSegment: false }`.
- Only read scopes are requested from providers.

## Consequences

- Recommendations are shown in AERA and are not pushed to source systems. Write-back needs its own ADR, with approval and audit design.
