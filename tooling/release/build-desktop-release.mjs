import { rejectForeign } from '../../infra/isolation/isolation.mjs'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const rawApiUrl = process.env.VITE_AERA_API_URL?.trim()
if (!rawApiUrl) {
  throw new Error('VITE_AERA_API_URL is required for an official desktop release')
}

let api
try {
  api = new URL(rawApiUrl)
} catch {
  throw new Error('VITE_AERA_API_URL must be an absolute URL')
}

rejectForeign(api.hostname)

const localHosts = new Set(['localhost', '127.0.0.1', '::1'])
if (
  api.protocol !== 'https:' ||
  localHosts.has(api.hostname) ||
  api.username ||
  api.password ||
  api.search ||
  api.hash
) {
  throw new Error(
    'Official desktop releases require a non-local HTTPS VITE_AERA_API_URL without credentials, query, or fragment',
  )
}

const desktopPackage = JSON.parse(
  readFileSync(new URL('../../apps/desktop/package.json', import.meta.url), 'utf8'),
)
const version = process.env.VITE_AERA_VERSION?.trim() || desktopPackage.version
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  throw new Error('Official Desktop VITE_AERA_VERSION must be strict MAJOR.MINOR.PATCH')
}
const origin = api.origin
const csp = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  `connect-src 'self' ipc: http://ipc.localhost ${origin}`,
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ')

const thumbprint = process.env.AERA_WINDOWS_CERT_THUMBPRINT?.trim()
const config = {
  app: { security: { csp } },
  ...(thumbprint
    ? {
        bundle: {
          windows: {
            certificateThumbprint: thumbprint,
            digestAlgorithm: 'sha256',
            timestampUrl:
              process.env.AERA_WINDOWS_TIMESTAMP_URL?.trim() || 'http://timestamp.digicert.com',
            tsp: true,
          },
        },
      }
    : {}),
}

process.stdout.write(
  `build:desktop:release api=${api.toString()} origin=${origin} version=${version}\n`,
)
process.stdout.write(
  `build:desktop:release signing=${thumbprint ? 'configured' : 'unsigned-smoke'}\n`,
)

const desktopDir = fileURLToPath(new URL('../../apps/desktop/', import.meta.url))
const tauriCli = fileURLToPath(
  new URL('../../apps/desktop/node_modules/@tauri-apps/cli/tauri.js', import.meta.url),
)
const tempDir = mkdtempSync(join(tmpdir(), 'aera-release-'))
const configPath = join(tempDir, 'tauri.release.json')
writeFileSync(configPath, JSON.stringify(config), 'utf8')

let result
try {
  result = spawnSync(
    process.execPath,
    [tauriCli, 'build', '--bundles', 'nsis', '--config', configPath],
    {
      cwd: desktopDir,
      stdio: 'inherit',
      env: {
        ...process.env,
        VITE_AERA_API_URL: api.toString().replace(/\/$/, ''),
        VITE_AERA_RELEASE: '1',
        VITE_AERA_VERSION: version,
      },
    },
  )
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}

if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)

const sha256 = (data) => createHash('sha256').update(data).digest('hex').toUpperCase()
const hashFile = (path) => sha256(readFileSync(path))
const nsisPatchedExeHash = (path) => {
  const source = readFileSync(path)
  const marker = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK')
  const replacement = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_NSS')
  const index = source.indexOf(marker)
  if (index < 0) throw new Error('Tauri bundle marker not found in restored release executable')
  const patched = Buffer.from(source)
  replacement.copy(patched, index)
  return sha256(patched)
}
const configuredTarget = process.env.CARGO_TARGET_DIR?.trim()
const targetDir = configuredTarget
  ? isAbsolute(configuredTarget)
    ? configuredTarget
    : resolve(desktopDir, configuredTarget)
  : join(desktopDir, 'src-tauri', 'target')
const releaseDir = join(targetDir, 'release')
const releaseExe = join(releaseDir, 'aera-desktop.exe')
const nsisDir = join(releaseDir, 'bundle', 'nsis')
const setup = existsSync(nsisDir)
  ? readdirSync(nsisDir)
      .filter((name) => name.toLowerCase().endsWith('-setup.exe'))
      .sort()
      .at(-1)
  : undefined

if (existsSync(releaseExe)) {
  process.stdout.write(
    `build:desktop:release restored-exe path=${releaseExe} sha256=${hashFile(releaseExe)}\n`,
  )
  process.stdout.write(
    `build:desktop:release nsis-installed-exe expected-sha256=${nsisPatchedExeHash(releaseExe)}\n`,
  )
}
if (setup) {
  const setupPath = join(nsisDir, setup)
  process.stdout.write(
    `build:desktop:release installer path=${setupPath} sha256=${hashFile(setupPath)}\n`,
  )
}
