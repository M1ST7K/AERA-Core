// Acceptance tests for spec §9 and §12 failure scenarios. Run: node --test .claude/content-factory/test
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as L from '../lib/ledger.mjs'
import { addSnapshot, normalizeSnapshot, summarize } from '../lib/metrics.mjs'
import { buildReport } from '../lib/report.mjs'
import { buildSlots, buildSlotsV7, localToUtc } from '../lib/schedule.mjs'
import { withLock } from '../lib/store.mjs'
import { diversityProblems, emptyRegistry, register } from '../lib/diversity.mjs'
import { FACTORY_ROOT, readJson } from '../lib/store.mjs'

const fullPlan = readJson(FACTORY_ROOT, 'plan/week1.json')
const plan = { ...fullPlan, prelaunch: undefined }
const liveConfig = readJson(FACTORY_ROOT, 'config/factory.json')
// Week-1 grid tests keep the 27.11 decisions (hourly X/Threads 09–22) as a legacy fixture; V7 is tested separately.
const config = {
  ...liveConfig,
  activePlan: undefined,
  channelPolicy: undefined,
  xThreadsActiveHours: { start: '09:00', end: '22:00', stepMinutes: 60 },
}
const v7plan = readJson(FACTORY_ROOT, 'plan/v7.json')
const T0 = '2026-11-30T05:00:00Z'
const META = {
  content_id: 'C',
  format_family: 'single',
  visual_family: 'photo',
  topic_family: 'технологии',
  meme_mechanism: 'observation',
  promotional: false,
  contains_series_character: false,
}

function readySlot(ledger, slotId, extra = {}) {
  L.attachVariant(
    ledger,
    slotId,
    {
      variant_id: `${slotId}#v1`,
      text: 'Пост',
      author: 'comedy-writer',
      asset: { url: 'https://res.cloudinary.com/x/a.jpg', rights: 'original' },
      antiCringe: { reviewer: 'anti-cringe-reviewer', criteria: { a: 2, b: 2, c: 2, d: 1, e: 1 } },
      route: 'original',
      meta: META,
      ...extra,
    },
    T0,
  )
  return L.markReady(ledger, slotId, T0)
}

function freshLedger() {
  const ledger = L.emptyLedger()
  L.ensureSlots(ledger, buildSlots(plan, config))
  return ledger
}

test('week-1 grid: 21 episodes × 3 platforms + 28 static, Moscow → UTC', () => {
  const slots = buildSlots(plan, config)
  assert.equal(slots.filter((s) => s.kind === 'video').length, 63)
  assert.equal(slots.filter((s) => s.kind === 'morning' || s.kind === 'evening').length, 28)
  assert.equal(new Set(slots.map((s) => s.slot_id)).size, slots.length, 'slot ids unique')
  assert.equal(localToUtc('2026-11-30', '09:00', 'Europe/Moscow'), '2026-11-30T06:00:00Z')
  assert.equal(slots.filter((s) => s.kind === 'short').length, 7 * 14 * 2, 'hourly 09–22 MSK')
  const noHours = buildSlots(plan, { ...config, xThreadsActiveHours: { start: null, end: null } })
  assert.equal(
    noHours.filter((s) => s.kind === 'short').length,
    0,
    'unknown hours: no invented slots',
  )
})

test('X/Threads hourly (owner decision 27.11) only inside configured hours', () => {
  const cfg = { ...config, xThreadsActiveHours: { start: '09:00', end: '21:00' } }
  const shorts = buildSlots(plan, cfg).filter((s) => s.kind === 'short')
  assert.equal(shorts.length, 7 * 13 * 2)
  const half = buildSlots(plan, {
    ...config,
    xThreadsActiveHours: { start: '09:00', end: '21:00', stepMinutes: 30 },
  })
  assert.equal(half.filter((s) => s.kind === 'short').length, 7 * 25 * 2)
})

test('rerun of schedule does not reset the week', () => {
  const ledger = freshLedger()
  readySlot(ledger, 'telegram@2026-11-30T10:00')
  assert.equal(L.ensureSlots(ledger, buildSlots(plan, config)), 0)
  assert.equal(ledger.slots['telegram@2026-11-30T10:00'].state, 'ready')
})

test('missing photo blocks a static post', () => {
  const ledger = freshLedger()
  L.attachVariant(ledger, 'instagram@2026-11-30T10:00', { variant_id: 'v1', text: 'Пост' }, T0)
  assert.throws(() => L.markReady(ledger, 'instagram@2026-11-30T10:00', T0), /image required/)
})

test('humor gate: below 8, any zero, or self-review fails', () => {
  const ledger = freshLedger()
  const slot = 'instagram@2026-11-30T18:00'
  const base = {
    variant_id: 'v',
    text: 'мем',
    author: 'w',
    asset: { url: 'u', rights: 'original' },
  }
  L.attachVariant(
    ledger,
    slot,
    { ...base, antiCringe: { reviewer: 'r', criteria: { a: 2, b: 2, c: 2, d: 2, e: 0 } } },
    T0,
  )
  assert.throws(() => L.markReady(ledger, slot, T0), /zero criterion/)
  L.attachVariant(
    ledger,
    slot,
    { ...base, antiCringe: { reviewer: 'w', criteria: { a: 2, b: 2, c: 2, d: 1, e: 1 } } },
    T0,
  )
  assert.throws(() => L.markReady(ledger, slot, T0), /must differ/)
})

test('expired trend blocks the slot', () => {
  const ledger = freshLedger()
  const slot = 'telegram@2026-11-30T18:00'
  L.attachVariant(
    ledger,
    slot,
    {
      variant_id: 'v',
      text: 'мем',
      author: 'w',
      asset: { url: 'u', rights: 'original' },
      antiCringe: { reviewer: 'r', criteria: { a: 2, b: 2, c: 2, d: 1, e: 1 } },
    },
    T0,
  )
  assert.throws(
    () =>
      L.markReady(ledger, slot, T0, {
        trend: { trend_id: 't1', expiresAt: '2026-11-29T00:00:00Z' },
      }),
    /expired/,
  )
})

test('published requires a platform id; duplicate publish refused', () => {
  const ledger = freshLedger()
  const slot = 'telegram@2026-11-30T10:00'
  readySlot(ledger, slot)
  L.claim(ledger, slot, T0)
  assert.throws(() => L.confirm(ledger, slot, {}, T0), /NO_EXTERNAL_ID/)
  L.confirm(ledger, slot, { externalId: 'tg-1', url: 'https://t.me/x/1' }, T0)
  assert.throws(() => L.claim(ledger, slot, T0), /DUPLICATE/)
})

test('timeout during publishing → reconcile, never blind retry', () => {
  const ledger = freshLedger()
  const slot = 'tiktok@2026-11-30T09:00'
  L.attachVariant(
    ledger,
    slot,
    { variant_id: 'v', asset: { url: 'https://v.mp4', rights: 'original' } },
    T0,
  )
  L.markReady(ledger, slot, T0)
  L.claim(ledger, slot, T0)
  assert.throws(() => L.claim(ledger, slot, '2026-11-30T05:05:00Z'), /IN_FLIGHT/)
  assert.throws(() => L.claim(ledger, slot, '2026-11-30T05:30:00Z'), /RECONCILE_REQUIRED/)
  L.reconcile(ledger, slot, { externalId: 'tt-9' }, '2026-11-30T05:31:00Z')
  assert.equal(ledger.slots[slot].state, 'published')
})

test('rate limit / auth loss: bounded retries then exhausted', () => {
  const ledger = freshLedger()
  const slot = 'telegram@2026-12-01T10:00'
  readySlot(ledger, slot)
  for (let i = 0; i < L.MAX_ATTEMPTS; i += 1) {
    L.claim(ledger, slot, T0)
    L.fail(ledger, slot, i ? '429 rate limit' : '401 auth lost', T0)
  }
  assert.throws(() => L.claim(ledger, slot, T0), /RETRY_EXHAUSTED/)
  L.skip(ledger, slot, 'registered skip after 3 failures', T0)
  assert.equal(ledger.slots[slot].state, 'skipped')
})

test('partial cross-posting is visible per episode', () => {
  const ledger = freshLedger()
  const ep = 'W1-TC01'
  for (const p of ['instagram_reels', 'tiktok']) {
    const slot = `${p}@2026-11-30T09:00`
    L.attachVariant(
      ledger,
      slot,
      { variant_id: 'm', asset: { url: 'https://v.mp4', rights: 'original' } },
      T0,
    )
    L.markReady(ledger, slot, T0)
    L.claim(ledger, slot, T0)
  }
  L.confirm(ledger, 'instagram_reels@2026-11-30T09:00', { externalId: 'ig-1' }, T0)
  L.fail(ledger, 'tiktok@2026-11-30T09:00', 'timeout', T0)
  const s = L.crossPostStatus(ledger, ep)
  assert.equal(s.partial, true)
  assert.deepEqual(s.published, ['instagram_reels'])
})

test('unavailable metric is null, not zero; non-numbers rejected', () => {
  const snap = normalizeSnapshot({
    platform: 'youtube',
    external_id: 'y',
    takenAt: '2026-12-01T06:00:00Z',
    publishedAt: '2026-11-30T06:00:00Z',
    source: 'windsor',
    metrics: { views: 10 },
  })
  assert.equal(snap.metrics.stayedToWatchPct, null)
  assert.equal(snap.window, '24h')
  assert.throws(() => normalizeSnapshot({ ...snap, metrics: { views: '10' } }), /number or null/)
  const store = { snapshots: [] }
  assert.equal(addSnapshot(store, snap).added, true)
  assert.equal(addSnapshot(store, snap).added, false, 'same snapshot twice is deduplicated')
  assert.equal(summarize(store.snapshots, {})[0].medians.views, 10)
})

test('report rerun is idempotent and keeps unknowns as —', () => {
  const ledger = freshLedger()
  const args = {
    ledger,
    metrics: { snapshots: [] },
    plan,
    config,
    notes: {},
    asOf: '2026-12-07T07:00:00Z',
  }
  const a = buildReport(args)
  assert.equal(a, buildReport(args))
  assert.match(a, /предварительный/)
  assert.match(buildReport({ ...args, asOf: '2026-12-13T17:00:00Z' }), /итоговый/)
})

test('concurrent run is refused by the lock', () => {
  const root = mkdtempSync(join(tmpdir(), 'cf-'))
  assert.throws(() => withLock(root, 'ledger', () => withLock(root, 'ledger', () => 1)), /LOCKED/)
  assert.equal(
    withLock(root, 'ledger', () => 2),
    2,
    'lock released after run',
  )
})

test('CLI end-to-end in an isolated copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'cf-cli-'))
  cpSync(join(FACTORY_ROOT, 'config'), join(root, 'config'), { recursive: true })
  cpSync(join(FACTORY_ROOT, 'plan'), join(root, 'plan'), { recursive: true })
  mkdirSync(join(root, 'data'))
  const cli = (...args) =>
    execFileSync(process.execPath, [join(FACTORY_ROOT, 'bin/cf.mjs'), ...args, '--root', root], {
      encoding: 'utf8',
    })
  assert.match(cli('schedule'), new RegExp(`"added": ${buildSlotsV7(v7plan, liveConfig).length}`))
  assert.match(cli('schedule'), /"added": 0/)
  const variant = join(root, 'v.json')
  writeFileSync(
    variant,
    JSON.stringify({
      variant_id: 'v1',
      text: 'x',
      author: 'w',
      asset: { url: 'u', rights: 'original' },
      antiCringe: { reviewer: 'r', criteria: { a: 2, b: 2, c: 2, d: 1, e: 1 } },
      meta: META,
      route: 'original',
      ownerApproval: 'approved',
    }),
  )
  cli('attach', 'telegram@2026-11-30T10:00', variant, '--now', T0)
  cli('ready', 'telegram@2026-11-30T10:00', '--now', T0)
  cli('claim', 'telegram@2026-11-30T10:00', '--now', T0)
  cli('confirm', 'telegram@2026-11-30T10:00', '--id', 'tg-1', '--now', T0)
  cli('report', '--asof', '2026-12-07T07:00:00Z')
  const md = readFileSync(join(root, 'reports/week-1.md'), 'utf8')
  assert.match(md, /AERA Media V7/)
  assert.match(md, /\| telegram \| \d+ \| 1 \|/)
  // Instagram is on legal hold in V7: the gate refuses it even with a perfect variant.
  cli('attach', 'instagram@2026-11-30T10:00', variant, '--now', T0)
  assert.throws(() => cli('ready', 'instagram@2026-11-30T10:00', '--now', T0))
})

test('§0.1 static gate: series characters, banned templates, repeats and carousels are blocked', () => {
  const reg = emptyRegistry()
  register(reg, {
    ...META,
    content_id: 'P1',
    platform: 'instagram',
    at: '2026-11-29T15:00:00Z',
    format_family: 'carousel',
    visual_family: 'photo-meme',
    topic_family: 'звонки',
  })
  const bad = {
    ...META,
    content_id: 'N',
    platform: 'instagram',
    at: T0,
    format_family: 'carousel',
    visual_family: 'photo-meme',
    topic_family: 'звонки',
    contains_series_character: true,
    text: 'А сколько у вас было звонков? Вася знает',
  }
  const p = diversityProblems(reg, bad).join(' | ')
  for (const re of [
    /series character in/,
    /вася/,
    /а сколько у вас/,
    /two carousels/,
    /same visual family/,
    /same topic/,
  ])
    assert.match(p, re)
  assert.deepEqual(
    diversityProblems(reg, {
      ...META,
      content_id: 'G',
      platform: 'instagram',
      at: T0,
      meme_mechanism: 'contrast',
      text: 'Чек выцвел',
    }),
    [],
  )
})

test('§0.1 window: ≥4 visual families, ≤2 promo, ≥5 non-sales posts in the last 10', () => {
  const reg = emptyRegistry()
  for (let i = 0; i < 9; i += 1)
    register(reg, {
      ...META,
      content_id: `X${i}`,
      platform: 'x',
      at: `2026-11-2${i}T10:00:00Z`,
      visual_family: i % 2 ? 'photo' : 'chart',
      topic_family: i % 2 ? 'звонки' : 'crm',
      meme_mechanism: `m${i}`,
      format_family: i < 2 ? 'carousel' : 'single',
      promotional: i < 3,
    })
  const p = diversityProblems(reg, {
    ...META,
    content_id: 'NEW',
    platform: 'x',
    at: '2026-11-30T10:00:00Z',
    visual_family: 'parody',
    topic_family: 'crm',
    meme_mechanism: 'z',
  }).join(' | ')
  for (const re of [/visual families/, /promotional/, /outside CRM/]) assert.match(p, re)
})

test('static slot cannot become ready without editorial meta; diversity runs in markReady', () => {
  const ledger = freshLedger()
  const slot = 'telegram@2026-12-01T10:00'
  const base = {
    text: 't',
    author: 'w',
    asset: { url: 'u', rights: 'original' },
    antiCringe: { reviewer: 'r', criteria: { a: 2, b: 2, c: 2, d: 1, e: 1 } },
  }
  L.attachVariant(ledger, slot, { variant_id: 'v', ...base }, T0)
  assert.throws(() => L.markReady(ledger, slot, T0), /editorial meta missing/)
  const reg = emptyRegistry()
  register(reg, { ...META, content_id: 'Prev', platform: 'telegram', at: T0 })
  L.attachVariant(ledger, slot, { variant_id: 'v2', ...base, meta: META }, T0)
  assert.throws(
    () => L.markReady(ledger, slot, '2026-12-01T06:00:00Z', { registry: reg }),
    /same visual family/,
  )
})

test('owner directive 27.11: minimal cards ≤20%, ≤2 in a row from one template, ≥5 families per 12', () => {
  const reg = emptyRegistry()
  for (let i = 0; i < 11; i += 1)
    register(reg, {
      ...META,
      content_id: `T${i}`,
      platform: 'threads',
      at: `2026-11-${10 + i}T10:00:00Z`,
      visual_family: i < 3 ? 'minimal-card' : ['photo', 'animal-photo', 'collage'][i % 3],
      topic_family: `t${i}`,
      meme_mechanism: `m${i}`,
      style_source: i >= 9 ? 'code-card' : `s${i}`,
    })
  const p = diversityProblems(reg, {
    ...META,
    content_id: 'NEW',
    platform: 'threads',
    at: '2026-11-30T10:00:00Z',
    visual_family: 'minimal-card',
    topic_family: 'new',
    meme_mechanism: 'new',
    style_source: 'code-card',
  }).join(' | ')
  for (const re of [/same generator/, /minimalist cards/, /fewer than 5 visual families/])
    assert.match(p, re)
})

test('§0.1 reset: routes, curated rights, remix conflict, missing file, rejection, owner approval', () => {
  const base = { kind: 'evening', channel: 'telegram', requiresImage: true, variant_id: 'v' }
  const v = {
    text: 't',
    author: 'a',
    meta: META,
    antiCringe: { reviewer: 'r', criteria: { a: 2, b: 2, c: 2, d: 1, e: 1 } },
  }
  const asset = { url: 'https://x/y.jpg', rights: 'original' }
  const g = (variant, ctx = {}, a = asset) =>
    L.gateProblems({ ...base, asset: a, variant }, ctx).join('|')
  assert.match(g(v), /route must be/)
  assert.match(
    g(
      { ...v, route: 'curate', source_url: 'https://t.me/a/1' },
      {},
      { url: 'u', rights: 'licensed' },
    ),
    /research-only/,
    'owner 28.11: no reposts even with a license',
  )
  assert.match(g({ ...v, route: 'remix' }), /new human conflict/)
  assert.match(
    g({ ...v, route: 'original', image_path: '/nope.jpg' }, { fileExists: () => false }),
    /image file missing/,
  )
  assert.match(
    g({ ...v, route: 'original', review_status: 'rejected', reason_codes: ['object-swap'] }),
    /rejected in review: object-swap/,
  )
  assert.match(g({ ...v, route: 'original' }, { calibration: { active: true } }), /owner approval/)
  assert.equal(
    g({ ...v, route: 'original', ownerApproval: 'approved' }, { calibration: { active: true } }),
    '',
  )
})

test('§0.1 references: permalink required, owner label separate, blind set hides authorship', async () => {
  const R = await import('../lib/references.mjs')
  const store = R.emptyReferences()
  const ref = {
    reference_id: 'R1',
    source_url: 'https://t.me/pikabu/52736',
    viewed_at: '2026-11-27T21:00:00Z',
    author: 'pikabu',
    observed_mechanism: ['неологизм'],
    rights: 'link_only',
  }
  assert.throws(
    () => R.addReference(store, { ...ref, source_url: 'https://trend.example' }),
    /permalink/,
  )
  assert.throws(() => R.addReference(store, { ...ref, rights: undefined }), /INCOMPLETE/)
  assert.equal(R.addReference(store, { ...ref, owner_label: 'forward' }), true)
  assert.equal(store.references[0].owner_label, null, 'agents cannot pre-fill the owner label')
  assert.equal(R.addReference(store, ref), false, 'duplicate url ignored')
  assert.throws(() => R.labelReference(store, 'R1', 'great'), /OWNER_LABEL/)
  R.labelReference(store, 'R1', 'forward', 'смешное слово', 'now')
  assert.deepEqual(R.patterns(store).byMechanism, { неологизм: { forward: 1, no_forward: 0 } })
  const set = R.blindSet(
    [
      { id: 'own-1', origin: 'aera', file: 'a.jpg' },
      { id: 'R1', origin: 'external', url: ref.source_url },
    ],
    'seed',
  )
  assert.equal(JSON.stringify(set.shown).includes('aera'), false)
  assert.equal(set.key.length, 2)
})

test('blind set never shows more than one own item in a row when origins are balanced', async () => {
  const R = await import('../lib/references.mjs')
  const items = ['a', 'b', 'c'].map((id) => ({ id, origin: 'aera' }))
  items.push(...['x', 'y', 'z'].map((id) => ({ id, origin: 'external' })))
  for (const seed of ['round4-2026-11-27', 's1', 's2', 's3']) {
    const origins = R.blindSet(items, seed).key.map((k) => k.origin)
    for (let i = 1; i < origins.length; i += 1) assert.notEqual(origins[i], origins[i - 1])
  }
})

test('HUMOR ENGINE: stages enforced, predictor separate, format after premise, ledger gate, honest A/B', async () => {
  const H = await import('../lib/humor.mjs')
  const store = H.emptyHumor()
  const base = {
    run_id: 'r1',
    author: 'comedy-writer',
    branch: 'deadpan',
    observation: { text: 'Instagram: «вложить деньги в налоги»', source_url: 'https://t.me/x/1' },
    premise: {
      reality: 'r',
      expectation: 'e',
      contradiction: 'c',
      unspoken_truth: 'u',
      specific_detail: 'd',
    },
    assumption_map: { target_assumption: 't', connector: 'k', reinterpretation: 'ri' },
    operators: ['literalization'],
  }
  assert.match(
    H.premiseProblems({ ...base, observation: { text: 'x' } }).join('|'),
    /source_url/,
    'no invented trends',
  )
  assert.match(H.premiseProblems({ ...base, operators: [] }).join('|'), /no comedic operator/)
  assert.match(
    H.premiseProblems({
      ...base,
      operators: ['misdirection', 'escalation', 'parody', 'callback'],
    }).join('|'),
    /more than 3/,
  )
  assert.match(H.premiseProblems({ ...base, format: 'photo' }).join('|'), /format chosen before/)
  const c = H.addConcept(store, base, 'now')
  assert.ok(c.premise_locked_at)
  assert.throws(
    () => H.updateConcept(store, c.concept_id, { owner_label: 'forward' }, 'n'),
    /owner/,
  )
  const all = Object.fromEntries(H.FILTER_TESTS.map((k) => [k, { result: 'pass' }]))
  H.updateConcept(store, c.concept_id, { filter: all }, 'n')
  assert.match(H.filterProblems(c).join('|'), /separate predictor/)
  H.updateConcept(
    store,
    c.concept_id,
    { predictability: { predictor: 'comedy-writer', guesses: ['x'], guessed: false } },
    'n',
  )
  assert.match(H.filterProblems(c).join('|'), /must not be the author/)
  H.updateConcept(
    store,
    c.concept_id,
    { predictability: { predictor: 'humor-predictor', guesses: ['x'], guessed: true } },
    'n',
  )
  assert.match(H.filterProblems(c).join('|'), /guessed the punchline/)
  H.updateConcept(
    store,
    c.concept_id,
    { predictability: { predictor: 'humor-predictor', guesses: ['x'], guessed: false } },
    'n',
  )
  assert.deepEqual(H.filterProblems(c), [])
  assert.match(H.productionProblems(c).join('|'), /blind review missing/)
  H.updateConcept(
    store,
    c.concept_id,
    {
      timing: { first_seen: 'f', expectation: 'e', switch: 's' },
      format: 'photo',
      final_text: 'txt',
      blind_review: {
        reviewer: 'anti-cringe-reviewer',
        verdict: 'keep',
        saw_author_rationale: true,
      },
      production: { image_path: '/nope.png', post_render_review: 'ok' },
    },
    'n',
  )
  const pp = H.productionProblems(c, { fileExists: () => false }).join('|')
  assert.match(pp, /saw the author rationale/)
  assert.match(pp, /rendered file missing/)
  // ledger refuses a humor slot without a passing concept
  const entry = {
    kind: 'evening',
    channel: 'telegram',
    humor: true,
    requiresImage: true,
    variant_id: 'v',
    asset: { url: 'u', rights: 'original' },
    variant: {
      text: 't',
      author: 'a',
      route: 'original',
      humor_id: c.concept_id,
      meta: META,
      antiCringe: { reviewer: 'r', criteria: { a: 2, b: 2, c: 2, d: 1, e: 1 } },
    },
  }
  assert.match(L.gateProblems(entry, { humor: store }).join('|'), /humor engine: stage 10/)
  assert.match(
    L.gateProblems(
      { ...entry, variant: { ...entry.variant, humor_id: 'H-none' } },
      { humor: store },
    ).join('|'),
    /no humor_id/,
  )
  // experiment: different budgets are invalid; equal budgets never become "proof"
  const items = (arm, n, f) =>
    Array.from({ length: n }, (_, i) => ({ arm, owner_label: i < f ? 'forward' : 'no_forward' }))
  assert.match(
    H.compareArms({ task: 't', items: [...items('engine', 3, 1), ...items('baseline', 2, 0)] })
      .verdict,
    /different budgets/,
  )
  assert.match(
    H.compareArms({ task: 't', items: [...items('engine', 3, 2), ...items('baseline', 3, 0)] })
      .verdict,
    /not proof/,
  )
})

test('HUMOR ENGINE v1.1: brevity, layout, verified fresh facts, batch layout diversity', async () => {
  const H = await import('../lib/humor.mjs')
  const pass = Object.fromEntries(H.FILTER_TESTS.map((k) => [k, { result: 'pass' }]))
  const c = {
    author: 'w',
    branch: 'deadpan',
    observation: { text: 'news', source_url: 'https://t.me/x/1', date: '2026-11-01T00:00:00Z' },
    premise: {
      reality: 'r',
      expectation: 'e',
      contradiction: 'c',
      unspoken_truth: 'u',
      specific_detail: 'd',
    },
    assumption_map: { target_assumption: 't', connector: 'k', reinterpretation: 'r' },
    operators: ['understatement'],
    premise_locked_at: 'x',
    filter: pass,
    predictability: { predictor: 'p', guesses: ['g'], guessed: false },
    punchline:
      'раз два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать',
  }
  const p = H.productionProblems(c, { now: '2026-11-28T00:00:00Z' }).join('|')
  assert.match(p, /punchline 15 words/)
  assert.match(p, /layout missing/)
  assert.match(p, /not verified by news-verifier/)
  assert.match(p, /27 days old/)
  assert.match(
    H.filterProblems({ ...c, filter: { ...pass, forced_pun: { result: 'fail' } } }).join('|'),
    /forced_pun/,
  )
  assert.deepEqual(H.batchProblems([{ layout: 'text-only' }, { layout: 'notice' }]), [])
  assert.match(
    H.batchProblems([{ layout: 'caption-over-image' }, { layout: 'caption-over-image' }]).join('|'),
    /used 2 times/,
  )
})

test('V7 plan (owner 28.11): 121 items, posts on 4 channels, video on 4, conditional extras, no VK, holds', () => {
  assert.equal(v7plan.items.length, 121)
  const slots = buildSlotsV7(v7plan, liveConfig)
  assert.equal(new Set(slots.map((s) => s.slot_id)).size, slots.length, 'unique slot ids')
  assert.equal(slots.filter((s) => s.kind === 'morning').length, 36 * 4)
  assert.equal(slots.filter((s) => s.kind === 'video').length, (36 + 7 + 6) * 4)
  assert.equal(slots.filter((s) => s.conditional).length, 7 * 4)
  assert.ok(!slots.some((s) => /vk|dzen|vc/i.test(s.channel)), 'no VK/Dzen/VC')
  assert.equal(slots.filter((s) => s.kind === 'short').length, 0, 'no hourly X/Threads grid')
  assert.equal(slots[0].dueAt, '2026-11-30T07:00:00Z', 'first post 10:00 MSK')
  const ig = { kind: 'morning', channel: 'instagram', variant_id: 'v', variant: { text: 't' } }
  assert.match(
    L.gateProblems(ig, { channelPolicy: liveConfig.channelPolicy }).join('|'),
    /instagram: hold/,
  )
})
