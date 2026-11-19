import { maskContactPiiInText, type CrmRecord } from '@aera/domain'

/**
 * What Ask AERA hands the external model about people. Owner decision (2026-11-19): names and
 * amounts may reach the model; email addresses, phone numbers and free-text notes are masked for
 * it by default. The cabinet's own CRM screens are unaffected: they read the store directly.
 *
 * Every fact builder gets CRM records only through `askModelCrmRecord` (via the scoped reader in
 * ask-aera-crm-facts), and `answerOpenWithCloudRu` passes the whole facts text through
 * `askModelFacts` as the last step before the prompt is built.
 */

export const ASK_MODEL_MASK = { email: '[email]', phone: '[phone]', notes: '[notes]' } as const

/** A person's name or label: kept, with any email or phone written inside it masked. */
export function askModelPersonText(value: string): string {
  return maskContactPiiInText(value, { email: true, phone: true })
}

const masked = (value: string | null | undefined, mask: string) =>
  value === null || value === undefined || value.trim() === '' ? null : mask

/**
 * The model's view of one CRM record: contact channels and free text replaced by placeholders,
 * custom property values (free text) dropped, names and amounts kept.
 */
export function askModelCrmRecord(record: CrmRecord): CrmRecord {
  switch (record.objectType) {
    case 'contact':
      return {
        ...record,
        properties: {},
        firstName: record.firstName === null ? null : askModelPersonText(record.firstName),
        lastName: record.lastName === null ? null : askModelPersonText(record.lastName),
        email: masked(record.email, ASK_MODEL_MASK.email),
        phone: masked(record.phone, ASK_MODEL_MASK.phone),
      }
    case 'company':
      return {
        ...record,
        properties: {},
        name: maskContactPiiInText(record.name, { email: true, phone: false }),
        phone: masked(record.phone, ASK_MODEL_MASK.phone),
      }
    case 'deal':
      return {
        ...record,
        properties: {},
        ...(record.lostReason !== undefined
          ? { lostReason: masked(record.lostReason, ASK_MODEL_MASK.notes) }
          : {}),
      }
  }
}

/**
 * Last pass over the facts text right before the prompt: any email address left in it is masked.
 * Phones are masked at the field level above, because the phone pattern would also hit amounts
 * and dates in the facts.
 */
export function askModelFacts(facts: string): string {
  return maskContactPiiInText(facts, { email: true, phone: false })
}
