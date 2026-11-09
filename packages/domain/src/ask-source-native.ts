/**
 * Shared first-party native field policy across REST catalog integrations.
 * Only single-level scalar keys are accepted. Owner consent never grants raw
 * nested documents, attachments, personal contact fields or credentials.
 */
export const ASK_SOURCE_NATIVE_PURPOSE = 'first_party_answer' as const
export const ASK_SOURCE_NATIVE_MAX_FIELDS = 16
export const ASK_SOURCE_NATIVE_MAX_DAYS = 30
export const ASK_SOURCE_NATIVE_PAGE_SIZE = 25

const FIELD = /^\p{L}[\p{L}\p{N}_-]{0,63}$/u
const BLOCKED = /(?:password|passwd|secret|token|authorization|cookie|credential|signature|private.?key|api.?key|client.?key|refresh|session|passport|ssn|passport|card.?number|cvv|medical|diagnos|patient|email|e.?mail|telephone|phone|address|birth|contact.?person|id.?document)/iu
const RESERVED = new Set(['__proto__', 'constructor', 'prototype'])

export function isAskSourceNativeField(value: unknown): value is string {
  return typeof value === 'string' && FIELD.test(value) &&
    !BLOCKED.test(value) && !RESERVED.has(value.toLowerCase())
}

export function validAskSourceNativeFields(fields: unknown): fields is string[] {
  return Array.isArray(fields) && fields.length >= 1 &&
    fields.length <= ASK_SOURCE_NATIVE_MAX_FIELDS &&
    new Set(fields).size === fields.length &&
    fields.every(isAskSourceNativeField)
}

export function isAskSourceNativeResourceKey(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(value)
}
