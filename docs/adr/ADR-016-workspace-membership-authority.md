# ADR-016: Workspace is the Organization aggregate; Membership owns tenant authority

- Status: Accepted
- Date: 2026-09-29

## Context

AERA PRODUCT LOGIC BLUEPRINT v1 names the tenant aggregate `Organization` and illustrates an
`owner_user_id` field. The existing production-oriented AERA architecture already has a mature
`Workspace` aggregate used by tenant-scoped repositories, connectors, analytics, audit and Desktop.

Adding a parallel Organization table or copying ownership into both Workspace and Membership would create
two sources of truth for tenant identity and owner authority.

## Decision

The Blueprint term **Organization** maps to the existing **Workspace** aggregate in implementation.

AERA will not introduce a second Organization aggregate merely to rename Workspace. Public copy may say
"company", "organization" or "workspace", but tenant identity remains one stable workspace id.

`WorkspaceMembership` is the sole source of truth for user-to-workspace authority. Ownership is represented
by an active membership with role `owner`.

There is deliberately no `owner_user_id` column on `workspaces`.

Authorization is resolved as:

1. authenticated User;
2. verified email where required;
3. active WorkspaceMembership for the requested workspace;
4. centralized permission matrix for the membership role;
5. later-phase Entitlements for paid capability access.

Role names are `owner | admin | member`. Business endpoint code checks permissions, not role strings or
role rank.

## Invariants

- Business data ownership remains `workspace_id`, never `user_id`.
- A workspace can have multiple members.
- One user can belong to multiple workspaces.
- Suspended/invited memberships do not grant tenant access.
- There must always be an explicit ownership-transfer procedure before a final owner can be removed; that
  workflow belongs to the Team/Admin phase.
- Billing owner authority is derived from permission `billing.manage`, currently granted only to `owner`.
- No second organization table, owner field, permission implementation or membership cache may become a
  competing source of authority.

## Compatibility

Existing routes and package names using `workspace` remain valid. New lifecycle endpoints may use
organization terminology at the product/API presentation layer, but they must resolve to the same Workspace
aggregate.

The legacy `viewer` role is migrated in place to `member`; it is not retained as an alias after the
migration.

## Consequences

AERA keeps one tenant boundary and one ownership model while still matching the product semantics of the
Blueprint. Future onboarding, billing, entitlements and team modules can attach to Workspace without a
tenant-data migration or duplicated authority checks.
