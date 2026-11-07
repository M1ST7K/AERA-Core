import { createDecipheriv } from 'node:crypto'

// Temporary release diagnostic. Fixed Airtable hosts only; output aggregated counts,
// HTTP status and no base/table names, IDs, tokens or records.
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const row = Buffer.concat(chunks).toString('utf8').trim().split('|')
if (row.length !== 5) throw Error('missing encrypted grant metadata')
const [workspaceId, connectionId, iv, tag, ciphertext] = row
const key = Buffer.from(process.env.AERA_CREDENTIALS_KEY ?? '', 'base64')
if (key.length !== 32) throw Error('credential key unavailable')
const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'))
decipher.setAAD(Buffer.from(`${workspaceId}:${connectionId}`))
decipher.setAuthTag(Buffer.from(tag, 'base64'))
const credentials = JSON.parse(Buffer.concat([
  decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final(),
]).toString('utf8'))
const token = credentials.accessToken
if (typeof token !== 'string' || token.length < 8) throw Error('OAuth token missing')
const seen = new Set()
const bases = []
let offset
let pageCount = 0
async function get(url) {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw Error(`provider_metadata_status_${response.status}`)
  return response.json()
}
do {
  const url = new URL('https://api.airtable.com/v0/meta/bases')
  if (offset) url.searchParams.set('offset', offset)
  const body = await get(url)
  if (!Array.isArray(body?.bases) || body.bases.length > 200)
    throw Error('invalid base metadata')
  for (const base of body.bases) {
    if (typeof base?.id !== 'string' || !/^app[A-Za-z0-9]{14}$/.test(base.id) || seen.has(base.id))
      throw Error('invalid base id')
    seen.add(base.id)
    bases.push(base.id)
  }
  offset = body.offset
  if (++pageCount > 20 || bases.length > 200 || (offset && typeof offset !== 'string'))
    throw Error('metadata page limit')
} while (offset)
let tables = 0
for (const baseId of bases) {
  const body = await get(new URL(`https://api.airtable.com/v0/meta/bases/${baseId}/tables`))
  if (!Array.isArray(body?.tables) || body.tables.length > 200)
    throw Error('invalid table metadata')
  tables += body.tables.length
}
console.log(JSON.stringify({ authorizedBases: bases.length, authorizedTables: tables, status: 'ok' }))
