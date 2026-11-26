import { describe, expect, it } from 'vitest'
import { parseWazzupLabelMessageAdd, WazzupLabelMessageError } from './wazzup-label-messages'

const NOW = new Date('2026-11-15T16:00:00.000Z')
const CHAT_TYPES = [
  'whatsapp',
  'whatsgroup',
  'viber',
  'instagram',
  'telegram',
  'telegroup',
  'vk',
  'avito',
  'max',
  'maxgroup',
] as const
const payload = (chatType: string, suffix = 1) => ({
  event: 'message.add',
  meta: {
    idempotency_key: '9ef07b18-e95f-4ba1-9981-63d95d8ed468',
    timestamp: Math.floor(NOW.getTime() / 1000),
  },
  data: [
    {
      message_id: `a14325c0-97c0-43dd-917e-f0ad7460b6a${suffix}`,
      channel_id: '5f3f029a-8e76-4203-9434-fd490f8db848',
      direction: 'inbound',
      timestamp: NOW.getTime(),
      text: 'REDACTED TEST ONLY',
      recipient: { chat_type: chatType, chat_id: 'test-chat_01' },
    },
  ],
})

describe('Wazzup Label official multichannel inbound messages', () => {
  it.each(CHAT_TYPES)('accepts the documented %s recipient type', (type) => {
    const result = parseWazzupLabelMessageAdd(payload(type), NOW)
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({
      chatType: type,
      direction: 'inbound',
      chatId: 'test-chat_01',
    })
  })

  it('ignores unsupported future channel types rather than inventing coverage', () => {
    expect(parseWazzupLabelMessageAdd(payload('unofficial-channel'), NOW)).toEqual([])
  })

  it('does not accept invalid identities or forged envelope metadata', () => {
    expect(() =>
      parseWazzupLabelMessageAdd(
        {
          ...payload('telegram'),
          meta: { timestamp: Math.floor(NOW.getTime() / 1000), idempotency_key: 'not-a-uuid' },
        },
        NOW,
      ),
    ).toThrow(WazzupLabelMessageError)
    expect(() =>
      parseWazzupLabelMessageAdd(
        {
          ...payload('max'),
          data: [{ ...payload('max').data[0], channel_id: 'unsafe' }],
        },
        NOW,
      ),
    ).toThrow(WazzupLabelMessageError)
  })

  it('rejects replayed provider message IDs within one webhook body', () => {
    const message = payload('telegram')
    expect(() =>
      parseWazzupLabelMessageAdd(
        {
          ...message,
          data: [message.data[0], message.data[0]],
        },
        NOW,
      ),
    ).toThrow(WazzupLabelMessageError)
  })
})
