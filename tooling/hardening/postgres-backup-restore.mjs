import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const databaseUrl = process.env.AERA_HARDENING_DATABASE_URL ?? process.env.DATABASE_URL

if (!databaseUrl) {
  throw new Error('DATABASE_URL or AERA_HARDENING_DATABASE_URL is required')
}

const target = new URL(databaseUrl)
const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
if (
  !loopbackHosts.has(target.hostname) &&
  process.env.AERA_HARDENING_ALLOW_REMOTE_DESTRUCTIVE !== '1'
) {
  throw new Error(
    'Remote backup/restore probes are disabled by default; set AERA_HARDENING_ALLOW_REMOTE_DESTRUCTIVE=1 only for an explicitly disposable staging database',
  )
}

function postgresConnection(url, databaseOverride) {
  const parsed = new URL(url)
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('Hardening backup/restore requires a PostgreSQL connection URL')
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
  if (!database) throw new Error('PostgreSQL connection URL must include a database name')

  const env = {
    ...process.env,
    PGHOST: parsed.hostname,
    PGPORT: parsed.port || '5432',
    PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password),
    PGDATABASE: databaseOverride ?? database,
  }
  const sslmode = parsed.searchParams.get('sslmode')
  if (sslmode) env.PGSSLMODE = sslmode

  return { env, database }
}

async function run(binary, args, env) {
  try {
    return await execFileAsync(binary, args, {
      env,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`${binary} failed: ${detail.replaceAll(databaseUrl, '[DATABASE_URL]')}`)
  }
}

const { env: sourceEnv, database: sourceDatabase } = postgresConnection(databaseUrl)
const suffix = `${process.pid}_${Date.now()}`
const restoreDatabase = `aera_restore_${suffix}`.slice(0, 63)
const probeToken = randomUUID()
const directory = await mkdtemp(join(tmpdir(), 'aera-backup-restore-'))
const backupPath = join(directory, 'aera.dump')
let restoreCreated = false
let probeCreated = false

try {
  await run(
    'psql',
    [
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      'DROP TABLE IF EXISTS public.phase12_backup_probe; CREATE TABLE public.phase12_backup_probe (token text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());',
    ],
    sourceEnv,
  )
  probeCreated = true
  await run(
    'psql',
    [
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      `INSERT INTO public.phase12_backup_probe(token) VALUES ('${probeToken}')`,
    ],
    sourceEnv,
  )

  await run(
    'pg_dump',
    ['--format=custom', '--no-owner', '--no-privileges', '--file', backupPath],
    sourceEnv,
  )

  await run('createdb', [`--maintenance-db=${sourceDatabase}`, restoreDatabase], sourceEnv)
  restoreCreated = true

  const { env: restoreEnv } = postgresConnection(databaseUrl, restoreDatabase)
  await run(
    'pg_restore',
    ['--exit-on-error', '--no-owner', '--no-privileges', '--dbname', restoreDatabase, backupPath],
    restoreEnv,
  )

  const probe = await run(
    'psql',
    [
      '-v',
      'ON_ERROR_STOP=1',
      '-Atqc',
      `SELECT token FROM public.phase12_backup_probe WHERE token = '${probeToken}'`,
    ],
    restoreEnv,
  )
  if (probe.stdout.trim() !== probeToken) {
    throw new Error('Restored database did not contain the backup probe row')
  }

  const schema = await run(
    'psql',
    [
      '-v',
      'ON_ERROR_STOP=1',
      '-Atqc',
      "SELECT CASE WHEN to_regclass('public.workspaces') IS NOT NULL THEN 'ok' ELSE 'missing' END",
    ],
    restoreEnv,
  )
  if (schema.stdout.trim() !== 'ok') {
    throw new Error('Restored database is missing the canonical workspaces table')
  }

  console.log(
    JSON.stringify({
      gate: 'postgres-backup-restore',
      result: 'passed',
      sourceDatabase,
      restoreDatabase,
      probeRecovered: true,
      schemaRecovered: true,
    }),
  )
} finally {
  if (restoreCreated) {
    await run('dropdb', ['--if-exists', `--maintenance-db=${sourceDatabase}`, restoreDatabase], sourceEnv)
      .catch((error) => console.error(String(error)))
  }
  if (probeCreated) {
    await run(
      'psql',
      ['-v', 'ON_ERROR_STOP=1', '-c', 'DROP TABLE IF EXISTS public.phase12_backup_probe'],
      sourceEnv,
    ).catch((error) => console.error(String(error)))
  }
  await rm(directory, { recursive: true, force: true })
}
