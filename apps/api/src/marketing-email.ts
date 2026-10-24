import type { CrmStore } from '@aera/db'
import {
  isCrmEmail,
  type CrmContact,
  type MarketingEmailAudience,
  type MarketingEmailDelivery,
} from '@aera/domain'
import { HttpError } from './http'

export function parseEmailAudience(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, 'MARKETING_AUDIENCE_REQUIRED', 'errors.validation')
  const input = value as Record<string, unknown>
  if (
    input.type !== 'crm_contacts' ||
    !Array.isArray(input.contactIds) ||
    input.contactIds.length < 1 ||
    input.contactIds.length > 100 ||
    input.contactIds.some((id) => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id))
  )
    throw new HttpError(400, 'INVALID_MARKETING_AUDIENCE', 'errors.validation')
  return [...new Set(input.contactIds as string[])].sort()
}

export async function canonicalContacts(
  contacts: Pick<CrmStore, 'getRecords'> | undefined,
  workspaceId: string,
  contactIds: string[],
) {
  if (!contacts) throw new HttpError(503, 'MARKETING_CRM_UNAVAILABLE', 'errors.unavailable')
  const rows = await contacts.getRecords(workspaceId, 'contact', contactIds)
  if (
    contactIds.some(
      (id) =>
        !rows.some(
          (row) =>
            row.id === id &&
            row.workspaceId === workspaceId &&
            row.objectType === 'contact' &&
            !row.deletedAt,
        ),
    )
  )
    throw new HttpError(400, 'MARKETING_CONTACT_UNAVAILABLE', 'errors.validation')
  return rows.filter(
    (row): row is CrmContact =>
      row.objectType === 'contact' && row.workspaceId === workspaceId && !row.deletedAt,
  )
}

/** Resolve canonical CRM once at enqueue. No attributes.email, generic parent or recipient input. */
export async function snapshotEmailDeliveries(input: {
  contacts: Pick<CrmStore, 'getRecords'> | undefined
  workspaceId: string
  audience: MarketingEmailAudience | undefined
  resource: { id: string; name: string; body: string | null; tokens: string[] | null }
  effectId: string
  at: string
}): Promise<MarketingEmailDelivery[]> {
  if (!input.audience || !input.audience.contactIds.length)
    throw new HttpError(400, 'MARKETING_AUDIENCE_REQUIRED', 'errors.validation')
  if (!input.resource.body?.trim())
    throw new HttpError(400, 'MARKETING_EMAIL_BODY_REQUIRED', 'errors.validation')
  // A renderer must have an explicit field contract before personalised content is sent.
  if (input.resource.tokens?.length || /\{\{/.test(input.resource.body))
    throw new HttpError(400, 'MARKETING_TEMPLATE_UNRESOLVED', 'errors.validation')
  const contacts = await canonicalContacts(
    input.contacts,
    input.workspaceId,
    input.audience.contactIds,
  )
  return input.audience.contactIds.map((contactId) => {
    const contact = contacts.find((row) => row.id === contactId)!
    const email = contact.email?.trim() ?? ''
    const valid = isCrmEmail(email)
    return {
      effectId: input.effectId,
      resourceId: input.resource.id,
      contactId,
      recipient: valid ? email : null,
      subject: input.resource.name,
      body: input.resource.body!,
      status: valid ? 'queued' : 'failed',
      providerAcceptanceId: null,
      attempts: 0,
      error: valid ? null : 'CANONICAL_CRM_EMAIL_MISSING',
      createdAt: input.at,
      updatedAt: input.at,
    }
  })
}
