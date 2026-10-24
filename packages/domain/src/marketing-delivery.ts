import type { LifecycleEffect } from './customer-lifecycle'

/** Explicit CRM audience. LifecycleSubject attributes and generic parentId are not identities. */
export type MarketingEmailAudience = {
  resourceId: string
  contactIds: string[]
  updatedAt: string
}

export type MarketingDeliveryStatus = 'queued' | 'retrying' | 'accepted' | 'failed' | 'uncertain'

/** Immutable recipient and content snapshot, one row per intended canonical CRM contact. */
export type MarketingEmailDelivery = {
  effectId: string
  resourceId: string
  contactId: string
  recipient: string | null
  subject: string
  body: string
  status: MarketingDeliveryStatus
  providerAcceptanceId: string | null
  attempts: number
  error: string | null
  createdAt: string
  updatedAt: string
}

export function marketingDeliverySummary(rows: readonly MarketingEmailDelivery[]) {
  const counts = { queued: 0, retrying: 0, accepted: 0, failed: 0, uncertain: 0 }
  for (const row of rows) {
    // A stored status without provider evidence cannot turn a batch into a send.
    if (row.status === 'accepted' && !row.providerAcceptanceId?.trim()) counts.uncertain += 1
    else counts[row.status] += 1
  }
  const sent = rows.length > 0 && counts.accepted === rows.length
  const status = sent
    ? 'accepted'
    : counts.accepted > 0
      ? 'partial'
      : counts.uncertain > 0
        ? 'uncertain'
        : counts.retrying > 0
          ? 'retrying'
          : counts.queued > 0
            ? 'queued'
            : rows.length > 0
              ? 'failed'
              : 'not_configured'
  return { intended: rows.length, ...counts, status, sent }
}

/** Both persistence implementations reject malformed initial snapshots before any write. */
export function assertMarketingEmailEnqueue(
  effect: LifecycleEffect,
  rows: readonly MarketingEmailDelivery[],
): void {
  if (
    !['marketing_email.send', 'marketing_email.ab_start'].includes(effect.action) ||
    effect.status !== 'queued' ||
    effect.confirmation !== 'SEND' ||
    !effect.auditId ||
    rows.length < 1 ||
    rows.length > 100 ||
    new Set(rows.map((row) => row.contactId)).size !== rows.length ||
    rows.some(
      (row) =>
        row.effectId !== effect.id ||
        row.resourceId !== effect.resourceId ||
        !row.contactId ||
        !row.subject.trim() ||
        !row.body.trim() ||
        row.attempts !== 0 ||
        row.providerAcceptanceId !== null ||
        !['queued', 'failed'].includes(row.status) ||
        (row.status === 'queued' && !row.recipient?.trim()),
    )
  ) {
    throw new Error('INVALID_MARKETING_EMAIL_ENQUEUE')
  }
}
