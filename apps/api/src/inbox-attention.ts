/**
 * Explainable, data-backed Inbox attention. Never infer commercial value, negative sentiment,
 * deals or delivery from message text. A label archive cannot promise that a reply is possible.
 */
export const INBOX_REPLY_SLA_MINUTES = 120
export type InboxAttention = Readonly<{
  new: boolean
  needsReply: boolean
  priority: 'high' | null
  problem: 'channel_error' | 'outbound_failed' | null
}>

export type InboxAttentionInput = {
  status: 'open' | 'closed'
  unreadCount: number
  lastDirection: 'in' | 'out'
  lastMessageAt: string
  lastInboundAt?: string | null
  needsHumanReply?: boolean
  readOnly?: boolean
}

export function inboxAttention(
  item: InboxAttentionInput,
  options: { now: Date; channelError?: boolean; failedOutbound?: boolean },
): InboxAttention {
  const open = item.status === 'open'
  const newMessage = open && item.unreadCount > 0
  // Wazzup Label archives are historical until provider recipient/capability is verified.
  // Reading, auto-replies and unverified sends cannot satisfy the customer response obligation.
  const needsReply = open && item.readOnly !== true && item.needsHumanReply === true
  const customerAt = item.lastInboundAt ?? (item.lastDirection === 'in' ? item.lastMessageAt : null)
  const last = customerAt ? Date.parse(customerAt) : Number.NaN
  const overdue =
    needsReply &&
    Number.isFinite(last) &&
    options.now.getTime() - last >= INBOX_REPLY_SLA_MINUTES * 60_000
  const problem = open
    ? options.channelError
      ? 'channel_error'
      : options.failedOutbound
        ? 'outbound_failed'
        : null
    : null
  return { new: newMessage, needsReply, priority: overdue ? 'high' : null, problem }
}
