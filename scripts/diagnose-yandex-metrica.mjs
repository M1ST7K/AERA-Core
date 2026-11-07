import { createDecipheriv } from 'node:crypto'
const workspaceId = process.env.AERA_DIAG_WORKSPACE_ID
const connectionId = process.env.AERA_DIAG_CONNECTION_ID
const counterId = process.env.AERA_DIAG_COUNTER_ID
if (!/^ws_[0-9a-f-]{36}$/.test(workspaceId ?? '') ||
    !/^conn_[0-9a-f-]{36}$/.test(connectionId ?? '') ||
    !/^[1-9][0-9]{0,19}$/.test(counterId ?? '')) throw Error('Invalid diagnostic selection')
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const [iv, tag, ciphertext] = Buffer.concat(chunks).toString('utf8').trim().split('|')
if (!iv || !tag || !ciphertext) throw Error('Credential row missing')
const key = Buffer.from(process.env.AERA_CREDENTIALS_KEY ?? '', 'base64')
if (key.length !== 32) throw Error('Credential key unavailable')
const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'))
decipher.setAAD(Buffer.from(`${workspaceId}:${connectionId}`))
decipher.setAuthTag(Buffer.from(tag, 'base64'))
const credentials = JSON.parse(Buffer.concat([
  decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final(),
]).toString('utf8'))
const token = credentials.accessToken
if (typeof token !== 'string' || !token) throw Error('Source has no OAuth token')
const probes = [
  ['visits_daily', { metrics: 'ym:s:visits', dimensions: 'ym:s:date' }],
  ['purchases_by_id', { metrics: 'ym:s:ecommerceRevenue', dimensions: 'ym:s:purchaseID,ym:s:date' }],
  ['revenue_daily', { metrics: 'ym:s:ecommerceRevenue', dimensions: 'ym:s:date' }],
]
for (const [name, values] of probes) {
  const url = new URL('https://api-metrika.yandex.net/stat/v1/data')
  url.searchParams.set('ids', counterId)
  url.searchParams.set('date1', '6daysAgo')
  url.searchParams.set('date2', 'today')
  url.searchParams.set('accuracy', 'full')
  url.searchParams.set('limit', '1')
  url.searchParams.set('offset', '1')
  for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value)
  const response = await fetch(url, {
    headers: { authorization: `OAuth ${token}`, accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  })
  const body = await response.json().catch(() => null)
  const errors = Array.isArray(body?.errors) ? body.errors : []
  console.log(JSON.stringify({
    probe: name, status: response.status,
    providerCodes: errors.slice(0, 3).map((error) => ({
      code: typeof error?.code === 'number' ? error.code : null,
      type: typeof error?.error_type === 'string'
        ? error.error_type.replace(/[^a-zA-Z_]/g, '').slice(0, 50) : null,
    })),
    // No raw data, tokens, headers, provider-provided messages, or row samples.
  }))
}
