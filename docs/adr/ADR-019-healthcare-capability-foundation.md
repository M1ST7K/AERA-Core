# ADR-019: Healthcare integration capability foundation

- Status: Accepted
- Date: 2026-10-31

## Context

AERA needs to integrate with MIS/EHR, practice-management and medical CRM systems without turning
its core into a clinical record system or introducing provider-specific concepts. The existing
canonical model already represents the business facts needed for the first healthcare analytics
release, but the connector capability vocabulary cannot describe healthcare-specific data surfaces.

Clinical data (diagnoses, notes, treatment history, lab values, images and attachments) is not
required for the analytics-first v1 and creates a materially different privacy/security boundary.

## Decision

- Extend `ConnectorCapabilities` with provider-agnostic healthcare capabilities: patients,
  practitioners, appointments, encounters, invoices, referrals, schedules, campaigns,
  communications, NPS, reputation, loyalty and FHIR availability.
- Keep all healthcare capabilities false by default. Missing capability/data is unknown, never zero.
- Reuse existing canonical entities only for semantically safe mappings:
  - patient -> customer;
  - practitioner -> staff_member;
  - location -> location;
  - appointment -> booking;
  - service -> product_or_service;
  - payment -> payment.
- `defineCapabilities` derives the corresponding existing canonical aliases for patients,
  practitioners, appointments and services so existing metric and connector-contract behaviour
  stays provider-agnostic.
- Encounter, invoice, referral and schedule do not receive an automatic canonical mapping. A
  connector may map them only when its provider semantics justify an existing canonical concept,
  and it must declare that canonical capability explicitly.
- Add healthcare discovery categories. Categories remain metadata only and never drive behaviour.
- Keep restricted clinical content outside the healthcare v1 contract. A future clinical-data
  expansion requires its own security/compliance ADR and storage design.
- No database migration is introduced by this foundation.

## Consequences

- MEDODS, FHIR and future healthcare connectors can describe their real data surface without leaking
  provider names into core/domain packages.
- Existing connectors continue to receive the new capabilities as `false` through
  `defineCapabilities`.
- AERA can implement healthcare business analytics while preserving the current minimal-PII and
  read-only integration boundaries.
