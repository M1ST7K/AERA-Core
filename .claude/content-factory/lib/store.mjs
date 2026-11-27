// Durable JSON registries for the content factory. Git is the persistence layer between
// sessions; writes are atomic (tmp + rename) and guarded by an exclusive lock file so two
// runs (a scheduled task and a manual session) cannot interleave a read-modify-write.
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const FACTORY_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

export function resolveRoot(root) {
  return root ?? process.env.CF_ROOT ?? FACTORY_ROOT
}

export function readJson(root, rel, fallback) {
  const file = join(resolveRoot(root), rel)
  if (!existsSync(file)) {
    if (fallback !== undefined) return structuredClone(fallback)
    throw new Error(`missing registry ${rel}`)
  }
  return JSON.parse(readFileSync(file, 'utf8'))
}

export function writeJson(root, rel, value) {
  const file = join(resolveRoot(root), rel)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
  renameSync(tmp, file)
}

const STALE_LOCK_MS = 10 * 60 * 1000

// Runs fn while holding .state/<name>.lock. A lock older than 10 minutes is treated as left by
// a crashed run and taken over; a fresh one makes the second run fail fast instead of waiting.
export function withLock(root, name, fn) {
  const dir = join(resolveRoot(root), '.state')
  mkdirSync(dir, { recursive: true })
  const lock = join(dir, `${name}.lock`)
  let fd
  try {
    fd = openSync(lock, 'wx')
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const age = Date.now() - statSync(lock).mtimeMs
    if (age < STALE_LOCK_MS)
      throw new Error(`LOCKED: another run holds ${name} (${Math.round(age / 1000)}s)`, {
        cause: error,
      })
    rmSync(lock, { force: true })
    fd = openSync(lock, 'wx')
  }
  try {
    writeFileSync(fd, String(process.pid))
    return fn()
  } finally {
    closeSync(fd)
    rmSync(lock, { force: true })
  }
}
