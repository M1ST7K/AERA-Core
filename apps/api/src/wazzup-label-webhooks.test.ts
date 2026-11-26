import { describe, expect, it, vi } from 'vitest'
import { subscribeWazzupLabelWebhooks, deleteWazzupLabelWebhooks } from './wazzup-label-webhooks'

const token = 'customer-oauth-fixture'
const callback =
  'https://api.aera-platform.ru/v1/webhooks/wazzup-label/ws_fixture000/conn_fixture000'
const authorization = 'Bearer ' + 'p'.repeat(43)
const events = [
  'message.add',
  'message.status_update',
  'message.edit',
  'message.delete',
  'channel.status_update',
  'channel.qr_update',
  'messages_dump.status_update',
]
const accepted = {
  data: events.map((event, i) => ({
    id: [
      'd6c04-7623-43ae-a024-7b36c4004c13',
      'b0a26-10d9-4d47-8cda-892c9b471a05',
      'adf41f8b-33e4-4ef4-bb92-d2e7b0601255',
      'dbf4-07bd-4c24-942b-27d5c820c879',
      'e1f4-07bd-4c24-942b-27d5c820c871',
      'e2f4-07bd-4c24-942b-27d5c820c872',
      'e3f4-07bd-4c24-942b-27d5c820c873',
    ][i],
    event,
    url: callback,
    authorization_header: authorization,
  })),
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

describe('Wazzup Label customer Bearer webhook management', () => {
  it('registers fixed-host webhook events with exact per-connection authorization header', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => json(accepted))
    const result = await subscribeWazzupLabelWebhooks(token, callback, authorization, fetcher)
    expect(result.map((s) => s.event)).toEqual(events)
    const [url, init] = fetcher.mock.calls[0]!
    expect(url).toBe('https://tech.wazzup24.com/v2/webhooks')
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('error')
    expect(init?.headers).toMatchObject({ authorization: 'Bearer ' + token })
    expect(JSON.parse(String(init?.body))).toEqual({
      data: events.map((event) => ({
        event,
        url: callback,
        authorization_header: authorization,
      })),
    })
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('fails closed on non-own callback destinations, Basic credentials or incomplete response', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => json(accepted))
    await expect(
      subscribeWazzupLabelWebhooks(token, 'https://evil.invalid/hook', authorization, fetcher),
    ).rejects.toThrow('WAZZUP_LABEL_WEBHOOK_FAILED')
    await expect(
      subscribeWazzupLabelWebhooks('evil\rX', callback, authorization, fetcher),
    ).rejects.toThrow('WAZZUP_LABEL_WEBHOOK_FAILED')
    await expect(
      subscribeWazzupLabelWebhooks(token, callback, 'Basic fixture', fetcher),
    ).rejects.toThrow('WAZZUP_LABEL_WEBHOOK_FAILED')
    expect(fetcher).not.toHaveBeenCalled()
    for (const body of [
      { data: accepted.data.slice(0, 2) },
      { data: accepted.data.map((row) => ({ ...row, authorization_header: null })) },
      { data: accepted.data.map((row) => ({ ...row, url: 'https://evil.invalid/hook' })) },
    ])
      await expect(
        subscribeWazzupLabelWebhooks(token, callback, authorization, async () => json(body)),
      ).rejects.toThrow('WAZZUP_LABEL_WEBHOOK_FAILED')
  })

  it('removes only the exact returned subscriptions via customer Bearer', async () => {
    const subs = accepted.data.map(({ event, id }) => ({
      event,
      id,
    })) as Awaited<ReturnType<typeof subscribeWazzupLabelWebhooks>>
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))
    expect(await deleteWazzupLabelWebhooks(token, subs, fetcher)).toBe(true)
    const [url, init] = fetcher.mock.calls[0]!
    expect(url).toBe('https://tech.wazzup24.com/v2/webhooks')
    expect(init?.method).toBe('DELETE')
    expect(JSON.parse(String(init?.body))).toEqual({
      data: subs.map(({ id }) => ({ id })),
    })
  })

  it('does not leak returned provider body or false-positive a failed revoke', async () => {
    await expect(
      subscribeWazzupLabelWebhooks(token, callback, authorization, async () =>
        json({ data: { token: 'PRIVATE' } }, 403),
      ),
    ).rejects.toThrow('WAZZUP_LABEL_WEBHOOK_FAILED')
    const s = [{ event: 'message.add' as const, id: 'abc12345' }]
    expect(await deleteWazzupLabelWebhooks(token, s, async () => json(null, 500))).toBe(false)
  })
})
