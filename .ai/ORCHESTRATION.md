# Orchestration protocol

How multiple agents (or agent + human) work on AERA without stepping on each other.

## Files

| File         | Owner           | Purpose                                                       |
| ------------ | --------------- | ------------------------------------------------------------- |
| `TASK.md`    | task author     | The current task: goal, scope, acceptance criteria            |
| `STATE.json` | executing agent | Machine-readable phase status, verification results, blockers |
| `HANDOFF.md` | executing agent | What was done, what is left, how to continue                  |

## Loop

1. **Read** `AGENTS.md`, `TASK.md`, `STATE.json`, `HANDOFF.md`.
2. **Plan** against the blueprint phase order: domain → SDK → mocks → multi-source tests → DB →
   ingestion → apps → desktop → CI → docs. Do not skip ahead if an earlier phase is red.
3. **Implement** in small commits, one logical change each.
4. **Verify**: `pnpm format:check && pnpm check && pnpm test:contracts`; Rust fmt/clippy when
   `src-tauri` changes; Windows installer build via CI.
5. **Record**: update `STATE.json` (phases, test counts, blockers) and `HANDOFF.md`.

## Definition of done

A phase is done only when its tests pass, the boundaries lint passes, docs are updated and — for
anything touching the desktop — the NSIS `.exe` builds. Never mark done "except the installer".

## Escalate to a human when

- a change needs a secret, certificate or billing action;
- an ADR would have to be reversed;
- a real provider API contract is unclear.
