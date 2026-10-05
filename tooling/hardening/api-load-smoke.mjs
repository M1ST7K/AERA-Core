import { spawn } from 'node:child_process'
import { once } from 'node:events'

const requestCount = Number(process.env.AERA_LOAD_REQUESTS ?? 240)
const concurrency = Number(process.env.AERA_LOAD_CONCURRENCY ?? 24)
const maxP95Ms = Number(process.env.AERA_LOAD_MAX_P95_MS ?? 2_000)
const externalBaseUrl = process.env.AERA_LOAD_BASE_URL?.replace(/\/$/, '')
const port = Number(process.env.AERA_LOAD_PORT ?? 18_787)
const baseUrl = externalBaseUrl ?? `http://127.0.0.1:${port}`

for (const [name, value] of [
  ['AERA_LOAD_REQUESTS', requestCount],
  ['AERA_LOAD_CONCURRENCY', concurrency],
  ['AERA_LOAD_MAX_P95_MS', maxP95Ms],
]) {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`)
}
if (!Number.isInteger(requestCount) || !Number.isInteger(concurrency)) {
  throw new Error('AERA_LOAD_REQUESTS and AERA_LOAD_CONCURRENCY must be integers')
}

const command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
let server
let serverOutput = ''

function rememberOutput(chunk) {
  serverOutput = `${serverOutput}${chunk.toString()}`.slice(-20_000)
}

async function waitForHealth() {
  let lastError
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/v1/health/ready`)
      if (response.ok) return
      lastError = new Error(`readiness returned ${response.status}`)
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(
    `API did not become ready: ${lastError instanceof Error ? lastError.message : String(lastError)}\n${serverOutput}`,
  )
}

async function stopServer() {
  if (!server || server.exitCode !== null) return
  server.kill('SIGTERM')
  await Promise.race([
    once(server, 'exit'),
    new Promise((resolve) => setTimeout(resolve, 2_000)),
  ])
  if (server.exitCode === null) server.kill('SIGKILL')
}

try {
  if (!externalBaseUrl) {
    server = spawn(command, ['--filter', '@aera/api', 'start'], {
      env: {
        ...process.env,
        AERA_ENV: 'test',
        AERA_API_HOST: '127.0.0.1',
        AERA_API_PORT: String(port),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    server.stdout?.on('data', rememberOutput)
    server.stderr?.on('data', rememberOutput)
    await waitForHealth()
  }

  let token = process.env.AERA_LOAD_TOKEN
  if (!token) {
    if (externalBaseUrl) {
      throw new Error('AERA_LOAD_TOKEN is required when AERA_LOAD_BASE_URL targets an external API')
    }
    const session = await fetch(`${baseUrl}/v1/auth/demo-session`, { method: 'POST' })
    if (!session.ok) throw new Error(`demo session failed with ${session.status}`)
    token = (await session.json()).accessToken
  }
  if (typeof token !== 'string' || token.length === 0) throw new Error('Load token is empty')

  const bootstrap = await fetch(`${baseUrl}/v1/bootstrap`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!bootstrap.ok) throw new Error(`bootstrap failed with ${bootstrap.status}`)
  const bootstrapBody = await bootstrap.json()
  const workspaceId = bootstrapBody.organization?.id
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
    throw new Error('Load target session does not have an active workspace')
  }

  const paths = [
    '/v1/bootstrap',
    `/v1/workspaces/${workspaceId}/dashboard`,
    `/v1/workspaces/${workspaceId}/revenue`,
    `/v1/workspaces/${workspaceId}/sources`,
    `/v1/workspaces/${workspaceId}/data-quality`,
    `/v1/workspaces/${workspaceId}/insights`,
    `/v1/workspaces/${workspaceId}/connections`,
  ]
  const headers = { authorization: `Bearer ${token}` }

  for (let warmup = 0; warmup < Math.min(14, paths.length * 2); warmup += 1) {
    const response = await fetch(`${baseUrl}${paths[warmup % paths.length]}`, { headers })
    if (!response.ok) throw new Error(`warmup ${paths[warmup % paths.length]} => ${response.status}`)
    await response.arrayBuffer()
  }

  const latencies = []
  const failures = []
  let cursor = 0

  async function worker() {
    while (true) {
      const index = cursor
      cursor += 1
      if (index >= requestCount) return
      const path = paths[index % paths.length]
      const started = performance.now()
      try {
        const response = await fetch(`${baseUrl}${path}`, { headers })
        await response.arrayBuffer()
        latencies.push(performance.now() - started)
        if (!response.ok) failures.push({ path, status: response.status })
      } catch (error) {
        latencies.push(performance.now() - started)
        failures.push({ path, error: error instanceof Error ? error.message : String(error) })
      }
    }
  }

  const started = performance.now()
  await Promise.all(Array.from({ length: Math.min(concurrency, requestCount) }, () => worker()))
  const durationMs = performance.now() - started
  const sorted = [...latencies].sort((a, b) => a - b)
  const percentile = (value) => sorted[Math.max(0, Math.ceil(sorted.length * value) - 1)] ?? 0
  const p50Ms = percentile(0.5)
  const p95Ms = percentile(0.95)
  const p99Ms = percentile(0.99)
  const requestsPerSecond = requestCount / (durationMs / 1_000)

  const result = {
    gate: 'api-load-smoke',
    result: failures.length === 0 && p95Ms <= maxP95Ms ? 'passed' : 'failed',
    requests: requestCount,
    concurrency,
    durationMs: Math.round(durationMs),
    requestsPerSecond: Number(requestsPerSecond.toFixed(1)),
    p50Ms: Math.round(p50Ms),
    p95Ms: Math.round(p95Ms),
    p99Ms: Math.round(p99Ms),
    maxP95Ms,
    failures: failures.slice(0, 10),
  }
  console.log(JSON.stringify(result))

  if (failures.length > 0) throw new Error(`API load smoke had ${failures.length} failed requests`)
  if (p95Ms > maxP95Ms) {
    throw new Error(`API load smoke p95 ${Math.round(p95Ms)}ms exceeded ${maxP95Ms}ms`)
  }
} finally {
  await stopServer()
}
