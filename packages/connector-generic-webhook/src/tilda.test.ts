import { describe, expect, it } from 'vitest'
import { parseTildaEvents } from './tilda'

const now = '2026-11-11T09:00:00.000Z'

describe('direct Tilda webhook parsing', () => {
  it('accepts the official connection handshake but produces no real data', () => {
    expect(parseTildaEvents('test=test', 'application/x-www-form-urlencoded', now)).toEqual([])
    expect(parseTildaEvents('{"test":"test"}', 'application/json', now)).toEqual([])
  })

  it('normalizes Tilda form-encoded leads without leaking personal form fields', () => {
    const body =
      'tranid=1111%3A2222&formid=form1&Name=Private&Email=secret%40mail.com&Phone=123&COOKIES=cookie&aera_lead_id=al_42'
    const [event] = parseTildaEvents(body, 'application/x-www-form-urlencoded; charset=UTF-8', now)
    expect(event).toEqual({
      event_id: 'tilda:lead:1111:2222',
      occurred_at: now,
      entity_type: 'lead',
      operation: 'created',
      external_id: '1111:2222',
      fields: { status: 'new', aera_lead_id: 'al_42' },
    })
    expect(JSON.stringify(event)).not.toContain('Private')
    expect(JSON.stringify(event)).not.toContain('secret@mail.com')
    expect(JSON.stringify(event)).not.toContain('cookie')
  })

  it('uses provider order ids and only explicit valid currency amounts, never a confirmed payment', () => {
    const payload = JSON.stringify({
      tranid: 'lead1',
      payment: { orderid: 'order2', amount: '2990.50', currency: 'RUB' },
      Email: 'private',
    })
    expect(parseTildaEvents(payload, 'application/json', now)).toEqual([
      {
        event_id: 'tilda:order:order2',
        occurred_at: now,
        entity_type: 'order',
        operation: 'created',
        external_id: 'order2',
        fields: { status: 'new', amount: '2990.50', currency: 'RUB' },
      },
    ])
    expect(
      parseTildaEvents(
        'payment%5Borderid%5D=ord3&payment%5Bamount%5D=20',
        'application/x-www-form-urlencoded',
        now,
      )[0]?.fields,
    ).toEqual({ status: 'new' })
  })

  it('fails closed on missing identities, duplicate parameters, unknown media types and oversized bodies', () => {
    expect(() =>
      parseTildaEvents('Name=Private', 'application/x-www-form-urlencoded', now),
    ).toThrow()
    expect(() =>
      parseTildaEvents('tranid=1&tranid=2', 'application/x-www-form-urlencoded', now),
    ).toThrow()
    expect(() => parseTildaEvents('tranid=1', 'text/plain', now)).toThrow()
    expect(() =>
      parseTildaEvents('tranid=bad%0Aid', 'application/x-www-form-urlencoded', now),
    ).toThrow()
    expect(() =>
      parseTildaEvents('x'.repeat(65_537), 'application/x-www-form-urlencoded', now),
    ).toThrow()
  })
})
