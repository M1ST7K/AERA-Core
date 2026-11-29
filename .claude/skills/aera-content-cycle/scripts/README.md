# Media release gate

Read-only local validator for the existing publishing adapter; not a new
publisher, scheduler, hook or a replacement for human/legal approval.
Node 22+ and ffprobe required; unavailable tool/file/invalid JSON fails closed.
The script checks file hashes, basic stream metadata, explicit model/role
receipts, final review, exact authorization, and slot state. It does not
verify aesthetics, decode full audiovisual content, authenticate receipts
cryptographically, prove truth, or enforce publisher integration by itself.

## Contract

Candidate directory: one platform-specific immutable bundle. candidate.json
is hashed as exact bytes. All paths are relative to that directory, real
files only, no path escape; SHA-256 lowercase hex. Include each final asset
that will actually be sent (including caption, covers, subtitles, if sent).
Required roles: media (one or more ordered images for a post, one video for
short/original), caption, sources, review-log, technical-report, topic-brief,
concept-brief (the exact Opus-reviewed pre-production inputs). Product
purpose requires product-proof. A post with multiple media requires exactly
one slide-map, identical portrait 3:4 dimensions and distinct media hashes; every short/original requires
exactly one edit-plan and one shot-review-log (all per-clip stages, actual costs,
all attempts and owner/Opus approvals, per VIDEO_PRODUCTION_PROTOCOL). Media array order is publication order. Sources/technical/rights may contain
explicit reviewed limitations; a file existing is not proof of its contents.
Images PNG/JPEG/WebP, minimum 720 pixels each dimension; video MP4/MOV,
vertical, short 29.5–30.5 seconds, original 90–120.5 seconds. These are working
master minima, not substitute for channel-specific limits. Technical report
contains actual full-decode/playback checks separately.

Candidate fields: schemaVersion=1, id, revision (positive integer),
workbookVersion, slotId, channel, format=post|short|original,
purpose=editorial|consideration|product, topicFamily, visualFamily, mechanism,
audience, hypothesis, concepts (3 distinct textual concepts for post/short,
1 for approved original), artifacts=[{role,path,sha256}]. Concept string
distinctness is only a structural check; independent review judges variety.

The controller, not an author or final model, produces **authority.json in
a separate protected directory** from trusted actual runtime metadata and
authorization store. Do not copy model self-reports into runtimeEvidence.
The validator assumes this input comes from a trusted controller; directory
separation alone is not protection. Ensure workers cannot alter it, and
verify the controller's data source. If actual model cannot be verified,
do not emit a receipt. Each runtime receipt: agent, model, runId,
runtimeEvidence, candidateSha256, status=COMPLETE. The controller associates
earlier authoring runs with the final candidate through verified lineage;
the critic and final acceptance must inspect the exact final revision.
Do not mark an earlier draft review as current. Required receipt roles:
producer, smm-strategist, commercial-strategist, independent-critic,
art-director, fact-checker, plus researcher/copywriter (post) or
creative-director/screenwriter (short). The independent-critic must use exact claude-opus-5-5; all other roles in runs use exact claude-sonnet-5-5.
Approved ORIGINALS do not require new creative writing. Only the independent-critic in the receipt list uses Opus; every other role uses Sonnet. A role can have multiple calls, but run
IDs must be unique and receipt status must be complete.

Authority fields: schemaVersion=1, candidateSha256, runs, preflight,
critic {runId,candidateSha256,verdict,reviewedAt}, final
{agent,model,runId,runtimeEvidence,candidateSha256,verdict,reviewedAt,checks},
authorization {approved,authorizationId,evidence,id,revision,slotId,channel,
candidateSha256,expiresAt}, slotState=UNPUBLISHED, slotEvidence.
Preflight = {productionStartedAt, topic, concept}. Each stage receipt contains
agent=aera-media-independent-critic, model=claude-opus-5-5, runId,
runtimeEvidence, verdict=PASS, inputSha256 (matching its exact *-brief artifact),
lineageEvidence (trusted controller links that brief to the final candidate),
reviewedAt. Stage runs are unique and distinct from all runs and final;
topic <= concept < productionStartedAt <= critic.reviewedAt <= final.reviewedAt <= now.
The controller must block generation until both actual preflight reviews PASS,
record actual production start, and repeat affected stages on changed briefs.
This release validator checks receipts retrospectively, not actual generator access.
Old authority files without preflight or quality checks fail closed; do not backfill invented receipts.
Final model exactly claude-opus-5-5, run different from all receipt runs, including the independent Opus critic. The critic receipt must point to the Opus critic run on the identical candidate hash. Sonnet-only legacy critic receipts fail closed.
Each required check has status, evidence, reason. Keys: hook, originality,
meaning, structure, naturalness, visual, facts, product, rights, legal,
platform, commercial, budget, technical, diversity, funnel, text_slop,
visual_slop, template_diversity, stop_scroll, native_content, creative_approval
(actual owner agreement to the creative decisions and final creative version). In addition,
typography is required for every post; carousel_flow, save_value, zero_header,
microfooter for a post with multiple media; edit_dynamics, video_stages,
sound_direction and video_anti_slop for every short/original; none may be NA.
These are review receipts, not an automatic aesthetic, staged-render, cost,
owner-identity or shot-timing analysis. The controller must enforce all actual
Blender approval by Opus and owner before native MAGI-2 1080p, then per-clip
Opus and owner approval; no mandatory paid 480p draft or redundant generation.
Enforce MAGI-2-only, attempt limits, actual quote and authorized dynamic budget
before requests. The video_stages review includes 30 seconds of generated
Short action without titles, intro/outro or static padding; the budget review
includes actual attempts, costs and the 3 credits/finished-second target.
The release validator requires the shot-review-log and corresponding PASS receipts;
it cannot independently authenticate the owner or prevent a paid generation call. Only product
and funnel may be NA for non-product purpose, with rationale. All other
checks PASS; missing evidence, REWORK/HOLD, expiration, published slot,
mismatched hash/ID/channel or missing model blocks. Timestamps ISO UTC.

## Execution

```bash
node .claude/skills/aera-content-cycle/scripts/gate.mjs /path/to/candidate.json /protected/authority.json
node --test .claude/skills/aera-content-cycle/scripts/gate.test.mjs
# equivalent: pnpm test:media-gate
```

Exit 0 only for structurally valid authorized bundle; exit 1 for any blocker.
Do not use exit 0 as standalone permission. Existing scheduler/manual/retry
routes must all call gate and recheck the same payload immediately before
send using immutable staging and existing slot lock/idempotency logic.
Test protection of authority, actual model routing, full artifact playback,
and publisher bypass scenarios in the real factory. No publisher source or
runtime integration is supplied by this script. If not wired, HOLD.
The deterministic suite also runs through pnpm test:repo. It does not
require ffprobe for synthetic fixtures; real media checks do require ffprobe.
Test fixtures are synthetic and never real publication authorizations.
See [production protocol](../../../../docs/media/PRODUCTION_PROTOCOL.md).


Mandatory final checks for every format: current_rules (verified latest main SHA and actual read evidence), higgsfield_web_only (evidence of permitted native UI via Claude in Chrome for every Higgsfield operation, or verified non-use). MCP/API/CLI/SDK/connectors/integrations are forbidden, including read-only and fallback. The validator checks PASS receipts, not live network provenance or current GitHub HEAD; the actual controller must enforce freshness and the browser-only route before requests. The seven excluded IDs S02/S04/S06/S08/S13/S15/S17 must not pass release. First billing period 30 shorts + 5 ORIGINALS, planned 4,275 credits, reserve 1,725.
