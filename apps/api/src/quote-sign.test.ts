import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
const PNG = `data:image/png;base64,${'iVBORw0KGgo'.padEnd(200, 'A')}=`

async function call(method: string, path: string, body?: unknown, token: string | null = owner) {
  const response = await ctx.app.request(path, {
    method,
    headers: {
      'content-type': 'application/json',
      'user-agent': 'Mozilla/5.0 test',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, json: (text ? JSON.parse(text) : null) as Json }
}

async function draftQuote() {
  const quote = await call('POST', `${W}/commerce/quotes`, {
    currency: 'RUB',
    buyer: { name: 'ООО Север', email: null, taxId: null, address: null },
    lines: [{ name: 'Внедрение', unit: 'pcs', quantityMilli: 1000, unitPriceMinor: 5_000_000 }],
  })
  expect(quote.status).toBe(201)
  return quote.json
}

beforeEach(async () => {
  ctx = await bootstrapDemoApi({ now: () => new Date('2026-11-13T12:00:00.000Z') })
  owner = (await ctx.auth.issueSession(DEMO_USER_ID, 'test')).accessToken
})

describe('quote by link', () => {
  it('sends a draft, counts opens, lets the client sign once and tells the owner', async () => {
    const quote = await draftQuote()
    const shared = await call('POST', `${W}/commerce/quotes/${quote.id}/share`, {})
    expect(shared.status).toBe(201)
    expect(shared.json.status).toBe('sent')
    expect(shared.json.path).toBe(`/q/${DEMO_WORKSPACE_ID}/${shared.json.token}`)
    const pub = `/v1/public/quotes/${DEMO_WORKSPACE_ID}/${shared.json.token}`

    // A link preview (plain GET) is not an open.
    const page = await call('GET', pub, undefined, null)
    expect(page.status).toBe(200)
    expect(page.json.document).toMatchObject({
      number: quote.number,
      totals: { totalMinor: 5_000_000 },
    })
    expect(page.json.status).toBe('sent')
    expect((await call('GET', `${W}/commerce/quotes/${quote.id}/share`)).json.summary.views).toBe(0)

    await call('POST', `${pub}/opened`, {}, null)
    await call('POST', `${pub}/opened`, {}, null)
    const summary = (await call('GET', `${W}/commerce/quotes/${quote.id}/share`)).json.summary
    expect(summary).toMatchObject({ links: 1, views: 2, firstOpenedAt: '2026-11-13T12:00:00.000Z' })

    const unsigned = await call(
      'POST',
      `${pub}/sign`,
      { name: 'Иван Петров', signature: PNG, documentHash: page.json.documentHash },
      null,
    )
    expect(unsigned.status).toBe(400)
    expect(unsigned.json.error.fields.consent).toBe('REQUIRED')

    const stale = await call(
      'POST',
      `${pub}/sign`,
      { name: 'Иван Петров', signature: PNG, consent: true, documentHash: 'x' },
      null,
    )
    expect(stale.json.error.fields.documentHash).toBe('CHANGED')

    const signed = await call(
      'POST',
      `${pub}/sign`,
      {
        name: 'Иван Петров',
        position: 'Директор',
        signature: PNG,
        consent: true,
        documentHash: page.json.documentHash,
      },
      null,
    )
    expect(signed.status).toBe(200)
    expect(signed.json.status).toBe('accepted')
    expect(signed.json.signature).toMatchObject({ name: 'Иван Петров', position: 'Директор' })

    const again = await call(
      'POST',
      `${pub}/sign`,
      { name: 'Иван Петров', signature: PNG, consent: true, documentHash: page.json.documentHash },
      null,
    )
    expect(again.status).toBe(409)

    const stored = await call('GET', `${W}/commerce/quotes/${quote.id}`)
    expect(stored.json.status).toBe('accepted')
    const after = (await call('GET', `${W}/commerce/quotes/${quote.id}/share`)).json.summary
    expect(after.signed).toMatchObject({
      name: 'Иван Петров',
      documentHash: page.json.documentHash,
    })
    const signature = await call('GET', `${W}/commerce/quotes/${quote.id}/signature`)
    expect(signature.json.signature).toMatchObject({
      image: PNG,
      method: 'simple_electronic_signature',
      userAgent: 'Mozilla/5.0 test',
    })

    const feed = await call('GET', '/v1/me/notifications')
    const titles = JSON.stringify(feed.json)
    expect(titles).toContain('Клиент открыл КП')
    expect(titles).toContain('КП подписано')
  })

  it('lets the client decline, and hides unknown or foreign links', async () => {
    const quote = await draftQuote()
    const shared = await call('POST', `${W}/commerce/quotes/${quote.id}/share`, {})
    const pub = `/v1/public/quotes/${DEMO_WORKSPACE_ID}/${shared.json.token}`
    const declined = await call('POST', `${pub}/decline`, { reason: 'Дорого' }, null)
    expect(declined.status).toBe(200)
    expect(declined.json.status).toBe('declined')
    expect((await call('GET', `${W}/commerce/quotes/${quote.id}`)).json.status).toBe('declined')
    expect(
      (await call('GET', `${W}/commerce/quotes/${quote.id}/share`)).json.summary.declined,
    ).toMatchObject({ reason: 'Дорого' })
    const unknown = await call(
      'GET',
      `/v1/public/quotes/${DEMO_WORKSPACE_ID}/${'a'.repeat(43)}`,
      undefined,
      null,
    )
    expect(unknown.status).toBe(404)
    const foreign = await call(
      'GET',
      `/v1/public/quotes/ws_other/${shared.json.token}`,
      undefined,
      null,
    )
    expect(foreign.status).toBe(404)
    // Declined quotes cannot be shared again.
    expect((await call('POST', `${W}/commerce/quotes/${quote.id}/share`, {})).status).toBe(409)
  })
})
