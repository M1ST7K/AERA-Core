# CLAUDE.md

All agent rules live in [AGENTS.md](AGENTS.md) and [.ai/rules.md](.ai/rules.md).

Quick reminders:

- Core packages never import connectors; no provider names in core.
- No secrets in the desktop app; tokens in memory only.
- Unknown is `null` → `—`, never `0`. Expected revenue is never mixed with paid.
- Run `pnpm format:check && pnpm check` before committing.

## AERA Media tasks only

For content tasks, first read [MEDIA_BIBLE](docs/media/MEDIA_BIBLE.md) and its
four linked guides. Then use the project skills in
[.claude/skills](.claude/skills/README.md). Confirm the actual workbook, version,
IDs, approvals and budget. A named attachment is not an accessible file.
If missing, request the actual file; never recreate a second calendar.
These instructions apply to media tasks only; engineering rules still take precedence.
Review every requested content ID, revise concrete defects and review the revised artifact again.
Do not treat self-review as independent acceptance. No automatic publishing, spend, or unrelated code changes.

For static media, follow the editorial-artwork workflow and visual acceptance tests
in [VISUAL_BIBLE](docs/media/VISUAL_BIBLE.md). Default KPI-slide templates are not
acceptable. Review the actual exported image, not merely a prompt or description.

For media tasks, invoke the aera-content-cycle skill even when the user asks
in ordinary language; it is not permission to spend or publish. Route work to
the pinned Sonnet 5.5 project agents and final
acceptance to the separate Opus 5.5 agent. Follow the executable handoff and
release gate in [PRODUCTION_PROTOCOL](docs/media/PRODUCTION_PROTOCOL.md).
No alias, model fallback, self-approval, or publishing without the existing
authorization and successful gate. Check actual runtime model; missing evidence
means HOLD. Consult [TASTE_PROFILE](docs/media/TASTE_PROFILE.md) for owner feedback.

For carousels invoke aera-carousel-engine; for every video invoke
aera-cinema-engine (dynamic editing is a non-negotiable owner requirement).
Both are part of the existing Sonnet → independent Sonnet critic → Opus
acceptance workflow, not additional agents. Read REFERENCE_STUDY for actual
source observations; do not copy source assets or claim guaranteed virality.

## Optional author methods (media only)

Four installed P01 adapters: higgsfield-prompt-engine (dramatic structure),
higgsfield-acting-skill (character performance), higgsfield-fight-scene
(approved fictional screen action only), anamorphic-look (intentional
anamorphic look). Apply PRODUCTION_PROTOCOL §9.3 BEFORE reading any of them:
select zero or only the needed method per scene. Do not read the entire
vendor library or activate all four on a content ID. No author skill may
override the existing AERA rules, V7, models, budget, roles or release gate.

## Active static-media operation (owner decision, 2026-11-28)

Before any media task read [STATIC_MEDIA_OPERATIONS](docs/media/STATIC_MEDIA_OPERATIONS.md) and follow its startup checklist as actions, not a summary. Video production/release is paused until Higgsfield is available and authorized; preserve all video IDs/dates. For static posts and permitted comments use Claude in Chrome first, then mandatory Desktop Commander fallback check when the first route fails, with reconciliation before any retry and the same release gate. Generate the main visuals with a genuinely free permitted image model; code only for supporting charts/text/assembly, not full carousels. On receipt of V7 create/update actual scheduled tasks in the existing scheduler using the exact Moscow-time calendar and verify their IDs, next runs and dry-run. Do not invent dates, duplicate queues, bypass approvals, publish tests or spend. The current workbook and operational permission remain authoritative.

## AI-first editorial scope (owner decision, 2026-11-28)

For static content, the governing editorial topic is artificial intelligence,
with business, CRM and business analytics as its natural context. Read
EDITORIAL_POLICY §1/1.1 before producing an ID. Do not generate generic
psychology, company history or economics content merely because it appears
in the old V7. P01A IKEA effect is explicitly rejected; hold its old topic.
Audit the 72 static topics and propose a revised plan for owner approval;
preserve IDs, dates, time zone and video/ORIGINALS canon. No silent replacement
of the workbook or publication permissions. AI-first is not a requirement to
mention AERA in every post; distinguish market news from verified product
capabilities. Existing tools, costs, approvals and release gate remain.
