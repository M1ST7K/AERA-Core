#!/usr/bin/env node
// Content factory CLI. All commands read/write the JSON registries next to this file
// (override with CF_ROOT). Publishing APIs are called by Claude through MCP tools; this CLI
// owns the bookkeeping around them: claim → call API → confirm/fail, so reruns never duplicate.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import * as L from '../lib/ledger.mjs'
import { addSnapshot } from '../lib/metrics.mjs'
import { diversityProblems, emptyRegistry, register } from '../lib/diversity.mjs'
import { buildReport } from '../lib/report.mjs'
import * as R from '../lib/references.mjs'
import * as H from '../lib/humor.mjs'
import * as Cy from '../lib/cycle.mjs'
import { buildSlots, buildSlotsV7, scheduleBlockers } from '../lib/schedule.mjs'
import { readJson, resolveRoot, withLock, writeJson } from '../lib/store.mjs'

const [cmd, ...rest] = process.argv.slice(2)
const flags = {}
const positional = []
for (let i = 0; i < rest.length; i += 1) {
  if (rest[i].startsWith('--')) {
    const key = rest[i].slice(2)
    const next = rest[i + 1]
    flags[key] = next === undefined || next.startsWith('--') ? true : ((i += 1), next)
  } else positional.push(rest[i])
}
const root = resolveRoot(flags.root)
const now = flags.now ?? new Date().toISOString()
const out = (v) =>
  process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}\n`)

const load = () => {
  const config = readJson(root, 'config/factory.json')
  return {
    config,
    plan: readJson(root, config.activePlan?.file ?? 'plan/week1.json'),
    ledger: readJson(root, 'data/ledger.json', L.emptyLedger()),
  }
}
const slotsFor = (plan, config) =>
  plan.version === 'V7' ? buildSlotsV7(plan, config) : buildSlots(plan, config)

function mutateLedger(fn) {
  return withLock(root, 'ledger', () => {
    const ctx = load()
    const result = fn(ctx)
    writeJson(root, 'data/ledger.json', ctx.ledger)
    return result
  })
}

const readArgJson = (value) => JSON.parse(existsSync(value) ? readFileSync(value, 'utf8') : value)

const commands = {
  // Verify the canonical spec has not changed under the pinned checksum.
  'spec:check'() {
    const { config } = load()
    const file = flags.spec ?? join(root, '../../../Obsidian', config.spec.path)
    if (!existsSync(file))
      return out({
        ok: null,
        reason: `spec not checked out at ${file}`,
        pinned: config.spec.sha256,
      })
    const sha = createHash('sha256').update(readFileSync(file)).digest('hex')
    const ok = sha === config.spec.sha256
    out({ ok, sha, pinned: config.spec.sha256 })
    if (!ok) process.exitCode = 1
  },
  schedule() {
    const added = mutateLedger(({ ledger, plan, config }) =>
      L.ensureSlots(ledger, slotsFor(plan, config)),
    )
    const { config, ledger } = load()
    const blockers = scheduleBlockers(config)
    if (!process.env.TELEGRAM_BOT_TOKEN)
      blockers.push('telegram: TELEGRAM_BOT_TOKEN is not set in this environment')
    out({ added, totalSlots: Object.keys(ledger.slots).length, blockers })
  },
  status() {
    const { ledger, config } = load()
    const date = flags.date
    const rows = Object.values(ledger.slots).filter((s) => !date || s.date === date)
    const by = {}
    for (const s of rows) {
      by[s.channel] ??= {}
      by[s.channel][s.state] = (by[s.channel][s.state] ?? 0) + 1
    }
    const due = rows
      .filter((s) => s.dueAt <= now && !['published', 'skipped'].includes(s.state))
      .map((s) => `${s.slot_id} ${s.state}`)
    out({
      now,
      date: date ?? 'all',
      byChannel: by,
      overdue: due,
      blockers: scheduleBlockers(config),
    })
  },
  next() {
    const { ledger } = load()
    const hours = Number(flags.hours ?? 6)
    const until = new Date(Date.parse(now) + hours * 3600000).toISOString()
    out(
      Object.values(ledger.slots)
        .filter((s) => s.dueAt >= now && s.dueAt <= until)
        .map((s) => ({ slot: s.slot_id, dueAt: s.dueAt, state: s.state, content: s.content_id })),
    )
  },
  attach() {
    out(
      mutateLedger(({ ledger }) =>
        L.attachVariant(ledger, positional[0], readArgJson(positional[1]), now),
      ),
    )
  },
  ready() {
    const trend = flags.trend
      ? readJson(root, 'data/trends.json').cards.find((c) => c.trend_id === flags.trend)
      : undefined
    const registry = readJson(root, 'data/content.json', emptyRegistry())
    out(
      mutateLedger(({ ledger, config }) =>
        L.markReady(ledger, positional[0], now, {
          trend,
          registry,
          calibration: config.calibration,
          channelPolicy: config.channelPolicy,
          fileExists: existsSync,
          humor: readJson(root, 'data/humor.json', H.emptyHumor()),
          cycles: readJson(root, 'data/cycles.json', Cy.emptyCycles()),
        }),
      ),
    )
  },
  gate() {
    const { ledger } = load()
    const entry = ledger.slots[positional[0]]
    out({ slot: positional[0], problems: L.gateProblems(entry, { now }) })
  },
  // Check a candidate against the last 10 standalone materials of its platform (spec §0.1).
  diversity() {
    const registry = readJson(root, 'data/content.json', emptyRegistry())
    const candidate = { at: now, ...readArgJson(positional[0]) }
    const problems = diversityProblems(registry, candidate)
    out({ content_id: candidate.content_id, platform: candidate.platform, problems })
    if (problems.length) process.exitCode = 1
  },
  // Record a published or planned standalone material in the content history.
  'content:add'() {
    const item = readArgJson(positional[0])
    const added = withLock(root, 'content', () => {
      const registry = readJson(root, 'data/content.json', emptyRegistry())
      const ok = [].concat(item).map((i) => register(registry, i))
      writeJson(root, 'data/content.json', registry)
      return ok.filter(Boolean).length
    })
    out({ added })
  },
  // Reference registry (spec §0.1): add real viewed posts, record the owner's labels, build blind sets.
  'ref:add'() {
    const items = [].concat(readArgJson(positional[0]))
    out(
      withLock(root, 'references', () => {
        const store = readJson(root, 'data/references.json', R.emptyReferences())
        const added = items
          .map((i) => R.addReference(store, { viewed_at: now, ...i }))
          .filter(Boolean)
        writeJson(root, 'data/references.json', store)
        return { added: added.length }
      }),
    )
  },
  'ref:label'() {
    out(
      withLock(root, 'references', () => {
        const store = readJson(root, 'data/references.json', R.emptyReferences())
        const ref = R.labelReference(store, positional[0], positional[1], flags.reason, now)
        writeJson(root, 'data/references.json', store)
        return ref
      }),
    )
  },
  'ref:patterns'() {
    out(R.patterns(readJson(root, 'data/references.json', R.emptyReferences())))
  },
  blind() {
    const set = R.blindSet(readArgJson(positional[0]), flags.seed ?? now)
    withLock(root, 'references', () => {
      const store = readJson(root, 'data/references.json', R.emptyReferences())
      store.blindTests.push({ at: now, key: set.key, owner_labels: null })
      writeJson(root, 'data/references.json', store)
    })
    out(set.shown)
  },
  // HUMOR ENGINE: concepts move through the 12 stages as data (see skill aera-humor-engine).
  'humor:add'() {
    const items = [].concat(readArgJson(positional[0]))
    out(
      withLock(root, 'humor', () => {
        const store = readJson(root, 'data/humor.json', H.emptyHumor())
        const added = items.map((c) => {
          const rec = H.addConcept(store, c, now)
          return { id: rec.concept_id, problems: H.premiseProblems(rec) }
        })
        writeJson(root, 'data/humor.json', store)
        return added
      }),
    )
  },
  'humor:update'() {
    out(
      withLock(root, 'humor', () => {
        const store = readJson(root, 'data/humor.json', H.emptyHumor())
        const c = H.updateConcept(store, positional[0], readArgJson(positional[1]), now)
        writeJson(root, 'data/humor.json', store)
        return {
          id: c.concept_id,
          problems: H.productionProblems(c, { fileExists: existsSync, now }),
        }
      }),
    )
  },
  'humor:check'() {
    const store = readJson(root, 'data/humor.json', H.emptyHumor())
    const c = store.concepts.find((x) => x.concept_id === positional[0])
    if (!c) throw new Error(`UNKNOWN_CONCEPT ${positional[0]}`)
    out({
      id: c.concept_id,
      premise: H.premiseProblems(c),
      filter: H.filterProblems(c),
      production: H.productionProblems(c, { fileExists: existsSync, now }),
    })
  },
  'humor:run'() {
    const store = readJson(root, 'data/humor.json', H.emptyHumor())
    const finals = store.concepts.filter((c) => c.run_id === positional[0] && c.final)
    out({ ...H.runSummary(store, positional[0]), batch: H.batchProblems(finals) })
  },
  'humor:experiment'() {
    const store = readJson(root, 'data/humor.json', H.emptyHumor())
    if (positional[1]) {
      withLock(root, 'humor', () => {
        const s2 = readJson(root, 'data/humor.json', H.emptyHumor())
        const exp = { experiment_id: positional[0], ...readArgJson(positional[1]) }
        s2.experiments = s2.experiments.filter((e) => e.experiment_id !== positional[0]).concat(exp)
        writeJson(root, 'data/humor.json', s2)
      })
      return out({ saved: positional[0] })
    }
    const exp = store.experiments.find((e) => e.experiment_id === positional[0])
    if (!exp) throw new Error(`UNKNOWN_EXPERIMENT ${positional[0]}`)
    out(H.compareArms(exp))
  },
  // Editorial cycle (docs/media): rounds, evidence, visual QA of the actual file, owner approval, release.
  ...(() => {
    const withCycles = (fn) =>
      withLock(root, 'cycles', () => {
        const store = readJson(root, 'data/cycles.json', Cy.emptyCycles())
        const r = fn(store)
        writeJson(root, 'data/cycles.json', store)
        return r
      })
    const brief = (rec) => ({
      content_id: rec.content_id,
      status: rec.status,
      rounds: rec.rounds.length,
      open: Cy.remainingBlocking(rec),
      release: Cy.releaseProblems(rec),
    })
    return {
      'cycle:round'() {
        out(
          brief(
            withCycles((st) =>
              Cy.addRound(st, positional[0], readArgJson(positional[1]), now, {
                kind: flags.kind,
                author: flags.author,
              }),
            ),
          ),
        )
      },
      'cycle:evidence'() {
        const add = readArgJson(positional[1])
        out(
          brief(
            withCycles((st) => {
              const rec = st.records[positional[0]]
              if (!rec) throw new Error(`UNKNOWN ${positional[0]}`)
              rec.evidence = add.evidence ?? rec.evidence
              rec.product = add.product ?? rec.product
              return rec
            }),
          ),
        )
      },
      'cycle:qa'() {
        out(
          brief(
            withCycles((st) =>
              Cy.visualQa(st, positional[0], readArgJson(positional[1]), now, {
                fileExists: existsSync,
                sha: Cy.fileSha,
              }),
            ),
          ),
        )
      },
      'cycle:hold'() {
        out(
          brief(
            withCycles((st) =>
              Cy.hold(st, positional[0], { reason: flags.reason, proposal: flags.proposal }, now),
            ),
          ),
        )
      },
      'cycle:resume'() {
        out(brief(withCycles((st) => Cy.resume(st, positional[0], flags.evidence, now))))
      },
      'cycle:approve'() {
        out(
          brief(
            withCycles((st) =>
              Cy.approve(
                st,
                positional[0],
                { by: flags.by, sha256: flags.sha, evidence: flags.evidence },
                now,
              ),
            ),
          ),
        )
      },
      'cycle:release'() {
        out(brief(withCycles((st) => Cy.markReleaseReady(st, positional[0], now))))
      },
      'cycle:status'() {
        const st = readJson(root, 'data/cycles.json', Cy.emptyCycles())
        const ids = positional.length ? positional : Object.keys(st.records)
        out(
          ids.map((id) =>
            st.records[id] ? brief(st.records[id]) : { content_id: id, status: null },
          ),
        )
      },
    }
  })(),
  claim() {
    out(mutateLedger(({ ledger }) => L.claim(ledger, positional[0], now)))
  },
  scheduled() {
    out(mutateLedger(({ ledger }) => L.markScheduled(ledger, positional[0], now, flags.ref)))
  },
  confirm() {
    out(
      mutateLedger(({ ledger }) =>
        L.confirm(
          ledger,
          positional[0],
          { externalId: flags.id, url: flags.url, publishedAt: flags.at },
          now,
        ),
      ),
    )
  },
  fail() {
    out(
      mutateLedger(({ ledger }) =>
        L.fail(ledger, positional[0], flags.reason ?? 'unspecified', now),
      ),
    )
  },
  skip() {
    out(mutateLedger(({ ledger }) => L.skip(ledger, positional[0], flags.reason, now)))
  },
  reconcile() {
    const found = flags.id ? { externalId: flags.id, url: flags.url, publishedAt: flags.at } : null
    out(mutateLedger(({ ledger }) => L.reconcile(ledger, positional[0], found, now)))
  },
  crosspost() {
    out(L.crossPostStatus(load().ledger, positional[0]))
  },
  'metrics:add'() {
    const items = [].concat(readArgJson(positional[0]))
    const res = withLock(root, 'metrics', () => {
      const store = readJson(root, 'data/metrics.json', { version: 1, snapshots: [] })
      const r = items.map((i) => addSnapshot(store, i))
      writeJson(root, 'data/metrics.json', store)
      return r
    })
    out({
      added: res.filter((r) => r.added).length,
      duplicates: res.filter((r) => !r.added).length,
    })
  },
  'trend:check'() {
    const { cards } = readJson(root, 'data/trends.json')
    out(
      cards.map((c) => ({
        trend_id: c.trend_id,
        stage: c.stage,
        expiresAt: c.expiresAt,
        fresh: !c.expiresAt || c.expiresAt >= now,
      })),
    )
  },
  report() {
    const ctx = load()
    const metrics = readJson(root, 'data/metrics.json', { version: 1, snapshots: [] })
    const notes = readJson(root, 'reports/week-1.notes.json', {})
    const md = buildReport({ ...ctx, metrics, notes, asOf: flags.asof ?? now })
    const file = join(root, 'reports/week-1.md')
    mkdirSync(join(root, 'reports'), { recursive: true })
    writeFileSync(file, md)
    out({ written: file, bytes: md.length })
  },
}

if (!commands[cmd]) {
  out(`usage: cf <${Object.keys(commands).join('|')}> [args] [--now ISO] [--root dir]`)
  process.exitCode = cmd ? 1 : 0
} else {
  try {
    commands[cmd]()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
