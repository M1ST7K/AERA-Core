/**
 * Real PostgreSQL cross-process Airtable rate-gate acceptance (not PGlite).
 * Use a new EMPTY, local disposable database named aera_qa_airtable_*.
 * No customer tables, OAuth credentials or Airtable/provider requests.
 *
 * Example, after starting a temporary PostgreSQL locally:
 * AERA_QA_AIRTABLE_PG_URL=postgres://qa:qa@127.0.0.1:55432/aera_qa_airtable_gate \
 *   pnpm exec tsx packages/db/qa/airtable-postgres-multiprocess.qa.ts
 */
import assert from 'node:assert/strict'
import { fork, type ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { MIGRATIONS_FOLDER } from '../src/index'

const databaseUrl = process.env.AERA_QA_AIRTABLE_PG_URL
if (!databaseUrl) throw new Error('AERA_QA_AIRTABLE_PG_URL is required')
const url = new URL(databaseUrl)
if (
  !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
  !['postgres:', 'postgresql:'].includes(url.protocol) ||
  !/^aera_qa_airtable_[a-z0-9_]+$/.test(url.pathname.slice(1)) ||
  url.search !== ''
)
  throw new Error('Refusing nonlocal, non-disposable, or parameterized database URL')

type Event = {
  type: 'ready' | 'dispatch' | 'done' | 'failed'
  phase?: string
  base?: string
  at?: number
}
type Job = {
  type: 'run'
  phase: string
  base: string
  count: number
  status: number
  holdMs: number
}
type Worker = {
  ready: Promise<void>
  run: (job: Job, onDispatch?: () => void) => Promise<Event[]>
  terminate: () => void
}
const BASE = 'app11111111111111'
const OTHER = 'app22222222222222'
const COOLDOWN = 'app33333333333333'
const SLOW = 'app44444444444444'

function worker(id: 'a' | 'b' | 'c'): Worker {
  const child: ChildProcess = fork(
    fileURLToPath(new URL('./airtable-postgres-worker.qa.ts', import.meta.url)),
    ['ws_airtable_qa_' + id],
    { execArgv: ['--import', import.meta.resolve('tsx')], env: process.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
  )
  let readyResolve!: () => void
  let readyReject!: (reason: Error) => void
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve
    readyReject = reject
  })
  let pending: {
    phase: string
    events: Event[]
    resolve: (events: Event[]) => void
    reject: (error: Error) => void
    onDispatch?: () => void
  } | null = null
  // Drain worker stderr without ever displaying connection strings or tokens.
  child.stderr?.on('data', () => {})
  child.on('message', (message: unknown) => {
    const event = message as Event
    if (event.type === 'ready') return readyResolve()
    if (event.type === 'failed') {
      const error = new Error('QA worker ' + id + ' reported a failure')
      pending?.reject(error)
      readyReject(error)
      return
    }
    if (!pending || event.phase !== pending.phase) return
    if (event.type === 'dispatch') {
      pending.events.push(event)
      pending.onDispatch?.()
    } else if (event.type === 'done') pending.resolve(pending.events)
  })
  child.on('error', (error) => {
    readyReject(error)
    pending?.reject(error)
  })
  child.on('exit', (code) => {
    if (code && code !== 0) {
      const error = new Error('QA worker ' + id + ' exited with code ' + code +
        ' (stderr omitted to avoid leaking connection details)')
      readyReject(error)
      pending?.reject(error)
    }
  })
  return {
    ready,
    run: (job, onDispatch) =>
      new Promise<Event[]>((resolve, reject) => {
        if (pending) return reject(new Error('Worker already used'))
        pending = { phase: job.phase, events: [], resolve, reject, onDispatch }
        child.send(job)
      }),
    terminate: () => {
      if (!child.killed) child.kill('SIGTERM')
    },
  }
}

function inspectSameBase(events: Event[]) {
  const times = events.map((event) => event.at!).sort((a, b) => a - b)
  assert.equal(times.length, 24, 'every scheduled same-base dispatch must occur')
  let minGap = Infinity
  for (let i = 1; i < times.length; i++) {
    const gap = times[i]! - times[i - 1]!
    minGap = Math.min(minGap, gap)
    assert.ok(gap >= 160, 'cross-process same-base dispatch burst: ' + gap + ' ms')
  }
  return { first: times[0]!, span: times.at(-1)! - times[0]!, minGap }
}

async function main() {
  const client = postgres(databaseUrl!, { max: 2, connect_timeout: 5 })
  let owned = false
  const workers: Worker[] = []
  try {
    const current = await client.unsafe('SELECT current_database() AS name')
    assert.equal(current[0]?.name, url.pathname.slice(1))
    const tables = await client.unsafe(
      "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public'",
    )
    const schemas = await client.unsafe(
      "SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND " +
      "nspname NOT IN ('public', 'information_schema')",
    )
    assert.equal(tables.length + schemas.length, 0,
      'The disposable QA database must be empty before any DDL')
    owned = true
    await client.unsafe('CREATE TABLE workspaces (id text PRIMARY KEY)')
    await client.unsafe(
      await readFile(join(MIGRATIONS_FOLDER, '0086_airtable_request_budget.sql'), 'utf8'),
    )
    await client.unsafe(
      "INSERT INTO workspaces (id) VALUES ('ws_airtable_qa_a'), " +
      "('ws_airtable_qa_b'), ('ws_airtable_qa_c')",
    )

    // Two independent OS processes share one physical base; a third process
    // reads an unrelated base without waiting behind their queue.
    const a = worker('a'), b = worker('b'), c = worker('c')
    workers.push(a, b, c)
    await Promise.all([a.ready, b.ready, c.ready])
    const [first, second, unrelated] = await Promise.all([
      a.run({ type: 'run', phase: 'one', base: BASE, count: 12, status: 200, holdMs: 0 }),
      b.run({ type: 'run', phase: 'two', base: BASE, count: 12, status: 200, holdMs: 0 }),
      c.run({ type: 'run', phase: 'three', base: OTHER, count: 6, status: 200, holdMs: 0 }),
    ])
    const same = inspectSameBase([...first, ...second])
    assert.equal(unrelated.length, 6)
    const unrelatedStart = Math.min(...unrelated.map((event) => event.at!))
    assert.ok(Math.abs(unrelatedStart - same.first) < 1_500,
      'Unrelated base unexpectedly blocked by same-base backlog')
    console.log(JSON.stringify({ check: 'independent-processes', sameBase: 24,
      otherBase: unrelated.length, minimumGapMs: same.minGap, spanMs: same.span, pass: true }))

    // No DB connection or transaction may be held for the duration of send().
    const holder = worker('a')
    workers.push(holder)
    await holder.ready
    let dispatchResolve!: () => void
    const dispatched = new Promise<void>((resolve) => { dispatchResolve = resolve })
    const held = holder.run({ type: 'run', phase: 'slow', base: SLOW, count: 1,
      status: 200, holdMs: 1_500 }, dispatchResolve)
    await dispatched
    const t = Date.now()
    const visible = await client.unsafe(
      "SELECT base_id FROM airtable_request_budgets WHERE base_id = $1", [SLOW],
    )
    const sqlMs = Date.now() - t
    assert.equal(visible[0]?.base_id, SLOW)
    assert.ok(sqlMs < 850, 'Slow HTTP blocked a separate SQL reader for ' + sqlMs + ' ms')
    await held
    console.log(JSON.stringify({ check: 'no-open-transaction', sqlMs, pass: true }))

    // Provider 429 must persist a 30-second shared cooldown; another base
    // must still proceed, and the next same-base request cannot fire early.
    const limited = worker('b'), retry = worker('c'), free = worker('a')
    workers.push(limited, retry, free)
    await Promise.all([limited.ready, retry.ready, free.ready])
    await limited.run({ type: 'run', phase: 'limited', base: COOLDOWN,
      count: 1, status: 429, holdMs: 0 })
    const blocked = await client.unsafe(
      'SELECT blocked_until FROM airtable_request_budgets WHERE base_id = $1', [COOLDOWN],
    )
    const blockedUntil = Date.parse(String(blocked[0]?.blocked_until))
    assert.ok(blockedUntil > Date.now() + 28_000, '429 cooldown was not stored')
    const startedAt = Date.now()
    const [after, other] = await Promise.all([
      retry.run({ type: 'run', phase: 'retry', base: COOLDOWN,
        count: 1, status: 200, holdMs: 0 }),
      free.run({ type: 'run', phase: 'other', base: 'app55555555555555',
        count: 1, status: 200, holdMs: 0 }),
    ])
    assert.ok(other[0]!.at! - startedAt < 2_000,
      '429 on one base blocked an independent base')
    assert.ok(after[0]!.at! >= blockedUntil - 50,
      'Cross-process retry ran before PostgreSQL cooldown ended')
    console.log(JSON.stringify({ check: '429-cooldown', pass: true,
      unrelatedBaseDelayMs: other[0]!.at! - startedAt }))
  } finally {
    for (const item of workers) item.terminate()
    if (owned) {
      await client.unsafe('DROP TABLE IF EXISTS airtable_request_budgets')
      await client.unsafe('DROP TABLE IF EXISTS workspaces')
    }
    await client.end()
  }
}

void main().catch((error: unknown) => {
  console.error('Airtable PostgreSQL QA failed: ' +
    (error instanceof Error ? error.message : 'unknown failure'))
  process.exitCode = 1
})
