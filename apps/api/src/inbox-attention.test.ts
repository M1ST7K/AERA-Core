import { describe, expect, it } from 'vitest'
import { inboxAttention, INBOX_REPLY_SLA_MINUTES } from './inbox-attention'

const now = new Date('2026-11-16T12:00:00.000Z')
const open = {
  status: 'open' as const,
  unreadCount: 2,
  needsHumanReply: true,
  lastDirection: 'in' as const,
  lastMessageAt: '2026-11-16T10:00:00.000Z',
}

describe('explainable Inbox attention', () => {
  it('marks overdue only at the two-hour server-time boundary', () => {
    expect(INBOX_REPLY_SLA_MINUTES).toBe(120)
    expect(inboxAttention(open, { now })).toEqual({
      new: true,
      needsReply: true,
      priority: 'high',
      problem: null,
    })
    expect(
      inboxAttention({ ...open, lastMessageAt: '2026-11-16T10:00:00.001Z' }, { now }).priority,
    ).toBeNull()
    expect(
      inboxAttention({ ...open, lastMessageAt: '2026-11-16T12:10:00Z' }, { now }).priority,
    ).toBeNull()
  })

  it('never assigns SLA to closed chats, delivered replies or unverified archives', () => {
    expect(inboxAttention({ ...open, status: 'closed' }, { now, channelError: true })).toEqual({
      new: false,
      needsReply: false,
      priority: null,
      problem: null,
    })
    expect(
      inboxAttention({ ...open, lastDirection: 'out', needsHumanReply: false }, { now }).priority,
    ).toBeNull()
    expect(inboxAttention({ ...open, readOnly: true }, { now })).toEqual({
      new: true,
      needsReply: false,
      priority: null,
      problem: null,
    })
    expect(inboxAttention({ ...open, lastMessageAt: 'not-a-date' }, { now }).priority).toBeNull()
  })

  it('uses original customer inbound for pending unread messages after a bot reply', () => {
    const botReplied = {
      ...open,
      lastDirection: 'out' as const,
      lastMessageAt: '2026-11-16T11:59:00.000Z',
      lastInboundAt: '2026-11-16T09:00:00.000Z',
    }
    expect(inboxAttention(botReplied, { now })).toEqual({
      new: true,
      needsReply: true,
      priority: 'high',
      problem: null,
    })
    // Reading without a human reply does not resolve the need to answer.
    expect(inboxAttention({ ...botReplied, unreadCount: 0 }, { now }).priority).toBe('high')
    expect(
      inboxAttention({ ...botReplied, unreadCount: 0, needsHumanReply: false }, { now }).priority,
    ).toBeNull()
    // Missing verified original inbound never gets a guessed overdue time.
    expect(inboxAttention({ ...botReplied, lastInboundAt: null }, { now }).priority).toBeNull()
  })

  it('distinguishes explicit broken-channel and failed-send evidence', () => {
    expect(inboxAttention(open, { now, channelError: true }).problem).toBe('channel_error')
    expect(inboxAttention(open, { now, failedOutbound: true }).problem).toBe('outbound_failed')
    expect(inboxAttention(open, { now }).problem).toBeNull()
  })
})
