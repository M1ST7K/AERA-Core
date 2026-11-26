/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory fakes of the repository contract */
import { describe, expect, it, vi } from 'vitest'
import { reconcileWazzupLabelWebhooks } from './wazzup-label-webhook-reconcile'

const token = 'customer-fixture-token'
const callback = 'https://api.aera-platform.ru/v1/webhooks/wazzup-label/ws_owner/conn_fixture'
const authorization = 'Bearer ' + 's'.repeat(43)
const events = [
  'message.add',
  'message.status_update',
  'message.edit',
  'message.delete',
  'channel.status_update',
  'channel.qr_update',
  'messages_dump.status_update',
] as const
const ids = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
  '55555555-5555-4555-8555-555555555555',
  '66666666-6666-4666-8666-666666666666',
  '77777777-7777-4777-8777-777777777777',
]
const stored = events.slice(0, 2).map((event, index) => ({ event, id: ids[index]! }))
const existing = stored.map(({ event, id }) => ({ event, id, url: callback }))
const exact = events.map((event, index) => ({
  event,
  id: ids[index]!,
  url: callback,
  authorization_header: authorization,
}))
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify({ data }), {
    status,
    headers: { 'content-type': 'application/json' },
  })

describe('Wazzup Label owner-only webhook reconcile transport', () => {
  it('validates saved IDs, patches only owned hooks, creates only missing events and returns every event ID', async () => {
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === 'GET')
        return json([
          ...existing,
          {
            id: '99999999-9999-4999-8999-999999999999',
            event: 'channel.qr_update',
            url: 'https://another-business.invalid/hook',
          },
        ])
      if (init?.method === 'PATCH') return json(exact.slice(0, 2))
      if (init?.method === 'POST') return json(exact.slice(2))
      throw new Error('unexpected')
    })
    const got = await reconcileWazzupLabelWebhooks(token, callback, authorization, stored, fetcher)
    expect(got).toEqual(events.map((event, index) => ({ event, id: ids[index] })))
    expect(fetcher).toHaveBeenCalledTimes(3)
    const [getUrl, get] = fetcher.mock.calls[0]!
    expect(getUrl).toBe('https://tech.wazzup24.com/v2/webhooks')
    expect(get?.method).toBe('GET')
    expect(get?.headers).toMatchObject({ authorization: 'Bearer ' + token })
    const [, patch] = fetcher.mock.calls[1]!
    const patched = JSON.parse(String(patch?.body)).data
    expect(patched).toHaveLength(2)
    expect(patched.map((s: any) => s.id)).toEqual(ids.slice(0, 2))
    expect(patched.every((s: any) => s.authorization_header === authorization)).toBe(true)
    const [, post] = fetcher.mock.calls[2]!
    const added = JSON.parse(String(post?.body)).data
    expect(added.map((s: any) => s.event)).toEqual(events.slice(2))
    expect(added.every((s: any) => !Object.hasOwn(s, 'id'))).toBe(true)
  })

  it('never mutates a missing, foreign, changed or shadowed saved subscription', async () => {
    const examples = [
      [],
      [{ ...existing[0], url: 'https://different.invalid/hook' }, existing[1]],
      [existing[0], { ...existing[1], event: 'message.delete' }],
      [...existing, { id: ids[3], event: 'channel.status_update', url: callback }],
    ]
    for (const remote of examples) {
      const fetcher = vi.fn<typeof fetch>(async () => json(remote))
      await expect(
        reconcileWazzupLabelWebhooks(token, callback, authorization, stored, fetcher),
      ).rejects.toThrow('WAZZUP_LABEL_WEBHOOK_FAILED')
      expect(fetcher).toHaveBeenCalledTimes(1)
    }
  })

  it('never mutates the provider on bad bearer, callback or duplicate local event IDs', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => json(existing))
    for (const attempt of [
      { access: 'bad\rheader', url: callback, subs: stored },
      { access: token, url: 'https://example.invalid/steal', subs: stored },
      { access: token, url: callback, subs: [...stored, stored[0]!] },
    ]) {
      await expect(
        reconcileWazzupLabelWebhooks(
          attempt.access,
          attempt.url,
          authorization,
          attempt.subs,
          fetcher,
        ),
      ).rejects.toThrow('WAZZUP_LABEL_WEBHOOK_FAILED')
    }
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('requires exact callback authorization echo and rejects ambiguous POST', async () => {
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === 'GET') return json(existing)
      if (init?.method === 'PATCH') return json(exact.slice(0, 2))
      return json([{ ...exact[2], authorization_header: null }, ...exact.slice(3)])
    })
    await expect(
      reconcileWazzupLabelWebhooks(token, callback, authorization, stored, fetcher),
    ).rejects.toThrow('WAZZUP_LABEL_WEBHOOK_FAILED')
  })
})
