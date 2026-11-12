import { describe, expect, it } from 'vitest'
import {
  resolveWazzupAccountFromChannels,
  WazzupAccountIdentityError,
} from './wazzup-label-account-identity'

const clientChannelA = '5a3a14e2-2ea3-4fdd-953e-caf12609fb01'
const clientChannelB = '5a3a14e2-2ea3-4fdd-953e-caf12609fb02'
const otherChannel = '5a3a14e2-2ea3-4fdd-953e-caf12609fb03'
const client = { data: [
  { channel_id: clientChannelA, transport: 'whatsapp' },
  { channel_id: clientChannelB, transport: 'tgapi' },
] }
const partner = { data: [
  { id: 12345678, channels: [
    { id: clientChannelA, name: 'hidden' }, { id: clientChannelB, name: 'hidden' },
  ] },
  { id: 87654321, channels: [{ id: otherChannel }] },
] }
const resolve = (clientValue: unknown, partnerValue: unknown, allPages = true) =>
  resolveWazzupAccountFromChannels(clientValue, partnerValue, allPages)

describe('Wazzup Label customer account binding via independent authenticated channel sets', () => {
  it('matches every customer Bearer channel to exactly one partner Basic account', () => {
    expect(resolve(client, partner)).toBe('12345678')
  })

  it('never claims an account without channel proof or full partner pagination', () => {
    for (const customer of [{ data: [] }, { data: [{ channel_id: otherChannel + 'x' }] }])
      expect(() => resolve(customer, partner)).toThrow(WazzupAccountIdentityError)
    expect(() => resolve(client, partner, false))
      .toThrow('WAZZUP_ACCOUNT_UNVERIFIED')
    expect(() => resolve(client, { data: [] }))
      .toThrow('WAZZUP_ACCOUNT_UNVERIFIED')
  })

  it('rejects two partner accounts sharing a channel or customer channels spanning accounts', () => {
    const duplicate = { data: [
      ...partner.data,
      { id: 88888888, channels: [{ id: clientChannelA }] },
    ] }
    expect(() => resolve(client, duplicate)).toThrow('WAZZUP_ACCOUNT_AMBIGUOUS')
    const mixed = { data: [
      { id: 12345678, channels: [{ id: clientChannelA }] },
      { id: 87654321, channels: [{ id: clientChannelB }] },
    ] }
    expect(() => resolve(client, mixed)).toThrow('WAZZUP_ACCOUNT_AMBIGUOUS')
  })

  it('rejects malformed identity, duplicate channels and provider data injections', () => {
    for (const [a, b] of [
      [null, partner],
      [client, { data: [{ id: 'not-an-account', channels: [] }] }],
      [client, { data: [{ id: 12345678, channels: null }] }],
      [client, { data: [{ id: 12345678, channels: [{ id: 'xxx' }] }] }],
      [{ data: [client.data[0], client.data[0]] }, partner],
      [client, { data: [partner.data[0], partner.data[0]] }],
      [client, { data: [{ id: 12345678, channels: [
        { id: clientChannelA }, { id: clientChannelA },
      ] }] }],
    ] as const) {
      expect(() => resolve(a, b)).toThrow('WAZZUP_ACCOUNT_DATA_INVALID')
    }
  })
})
