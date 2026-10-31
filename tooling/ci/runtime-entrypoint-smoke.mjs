import { spawn, execFileSync } from 'node:child_process'
import { createServer } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
const expectedSha = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: root,
  encoding: 'utf8',
}).trim().toLowerCase()

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('Could not allocate a local TCP port'))
        return
      }
      const { port } = address
      server.close((error) => (error ? reject(error) : resolve(port)))
    })
  })
}

function smokeEnv(extra) {
  return {
    ...process.env,
    AERA_ENV: 'test',
    AERA_BUILD_SHA: expectedSha,
    AERA_SYNC_INTERVAL_MS: '30000',
    TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_PUBLIC_BASE_URL: '',
    TELEGRAM_WEBHOOK_SECRET: '',
    AERA_MAX_BOT_TOKEN: '',
    AERA_MAX_BOT_USERNAME: '',
    AERA_MAX_WEBHOOK_SECRET: '',
    AERA_MAX_PUBLIC_BASE_URL: '',
    AERA_EMAIL_PROVIDER: '',
    AERA_RESEND_API_KEY: '',
    AERA_SMTP_HOST: '',
    AERA_SMTP_PORT: '',
    AERA_SMTP_USERNAME: '',
    AERA_SMTP_PASSWORD: '',
    AERA_EMAIL_FROM: '',
    AERA_EMAIL_VERIFY_URL: '',
    ...extra,
  }
}

function start(name, filter, env) {
  const child = spawn(pnpm, ['--filter', filter, 'start'], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  let output = ''
  const append = (chunk) => {
    output = `${output}${chunk.toString()}`.slice(-24_000)
  }
  child.stdout.on('data', append)
  child.stderr.on('data', append)
  child.once('error', append)
  return { name, child, output: () => output }
}

async function stop(runtime) {
  const { child } = runtime
  if (child.exitCode !== null) return
  try {
    if (process.platform === 'win32') child.kill('SIGTERM')
    else process.kill(-child.pid, 'SIGTERM')
  } catch {
    return
  }
  const deadline = Date.now() + 5_000
  while (child.exitCode === null && Date.now() < deadline) await sleep(50)
  if (child.exitCode === null) {
    try {
      if (process.platform === 'win32') child.kill('SIGKILL')
      else process.kill(-child.pid, 'SIGKILL')
    } catch {
      // Already exited between the check and the signal.
    }
  }
}

async function fetchUntil(runtime, url, validate) {
  const deadline = Date.now() + 20_000
  let lastError = 'not started'
  while (Date.now() < deadline) {
    if (runtime.child.exitCode !== null) {
      throw new Error(
        `${runtime.name} exited before becoming healthy (code ${runtime.child.exitCode})\n${runtime.output()}`,
      )
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_500) })
      const body = await response.text()
      if (response.ok) {
        const parsed = body ? JSON.parse(body) : null
        validate(parsed)
        return
      }
      lastError = `HTTP ${response.status}: ${body}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await sleep(150)
  }
  throw new Error(`${runtime.name} did not become healthy: ${lastError}\n${runtime.output()}`)
}

const apiPort = await freePort()
const workerPort = await freePort()
const runtimes = []

try {
  const api = start(
    'api',
    '@aera/api',
    smokeEnv({ AERA_API_HOST: '127.0.0.1', AERA_API_PORT: String(apiPort) }),
  )
  runtimes.push(api)
  await fetchUntil(api, `http://127.0.0.1:${apiPort}/v1/health`, (body) => {
    if (body?.status !== 'ok') throw new Error(`unexpected API health: ${JSON.stringify(body)}`)
    if (body?.commitSha !== expectedSha)
      throw new Error(`API SHA mismatch: expected ${expectedSha}, got ${body?.commitSha ?? 'null'}`)
  })

  const worker = start(
    'worker',
    '@aera/worker',
    smokeEnv({ AERA_WORKER_PORT: String(workerPort) }),
  )
  runtimes.push(worker)
  await fetchUntil(worker, `http://127.0.0.1:${workerPort}/health`, (body) => {
    if (body?.status !== 'ok') throw new Error(`unexpected worker health: ${JSON.stringify(body)}`)
    if (body?.commitSha !== expectedSha)
      throw new Error(`worker SHA mismatch: expected ${expectedSha}, got ${body?.commitSha ?? 'null'}`)
  })

  console.log(`runtime-entrypoint-smoke ok ${expectedSha}`)
} finally {
  await Promise.all(runtimes.map(stop))
}
