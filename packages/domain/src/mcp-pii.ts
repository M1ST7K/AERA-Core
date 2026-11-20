export const MCP_PII_FIELDS = ['email', 'phone', 'name', 'notes', 'contactId'] as const
export type McpPiiField = (typeof MCP_PII_FIELDS)[number]
export const MCP_PII_LEVELS = ['hidden', 'mask', 'open'] as const
export type McpPiiLevel = (typeof MCP_PII_LEVELS)[number]
export type McpPiiPolicy = Record<McpPiiField, McpPiiLevel>

export const DEFAULT_MCP_PII_POLICY: McpPiiPolicy = {
  email: 'hidden',
  phone: 'hidden',
  name: 'hidden',
  notes: 'hidden',
  contactId: 'hidden',
}

const KEY_ALIASES: Record<string, McpPiiField> = {
  email: 'email',
  mail: 'email',
  phone: 'phone',
  telephone: 'phone',
  mobile: 'phone',
  name: 'name',
  displayname: 'name',
  display_name: 'name',
  notes: 'notes',
  note: 'notes',
  comment: 'notes',
  contactid: 'contactId',
  contact_id: 'contactId',
}

export function parseMcpPiiPolicy(value: unknown): McpPiiPolicy | { field: string; code: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { field: 'fields', code: 'INVALID' }
  const source = value as Record<string, unknown>
  const policy = { ...DEFAULT_MCP_PII_POLICY }
  for (const key of Object.keys(source)) {
    if (!(MCP_PII_FIELDS as readonly string[]).includes(key))
      return { field: `fields.${key}`, code: 'UNSUPPORTED' }
  }
  for (const field of MCP_PII_FIELDS) {
    if (source[field] === undefined) continue
    const level = source[field]
    if (typeof level !== 'string' || !(MCP_PII_LEVELS as readonly string[]).includes(level))
      return { field: `fields.${field}`, code: 'INVALID' }
    policy[field] = level as McpPiiLevel
  }
  return policy
}

function fieldOfKey(key: string): McpPiiField | null {
  return KEY_ALIASES[key.replace(/-/g, '').toLowerCase()] ?? null
}

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi
const PHONE = /(?<![\dA-Z])(?:\+?\d[\d\s().-]{8,}\d)/gi

function redactString(value: string, policy: McpPiiPolicy): string {
  let next = value
  if (policy.email === 'hidden') next = next.replace(EMAIL, '')
  else if (policy.email === 'mask') next = next.replace(EMAIL, '[email]')
  if (policy.phone === 'hidden') next = next.replace(PHONE, '')
  else if (policy.phone === 'mask') next = next.replace(PHONE, '[phone]')
  return next.replace(/\s{2,}/g, ' ').trim()
}

/**
 * Replaces email addresses and phone numbers inside free text with `[email]` / `[phone]`, with
 * the same patterns as the MCP projection, keeping the text's layout (no whitespace folding).
 * The phone pattern also matches long digit runs such as dates, so pass `phone: false` for text
 * that carries amounts or dates.
 */
export function maskContactPiiInText(
  value: string,
  fields: { email: boolean; phone: boolean },
): string {
  let next = value
  if (fields.email) next = next.replace(EMAIL, '[email]')
  if (fields.phone) next = next.replace(PHONE, '[phone]')
  return next
}

function redactName(value: string, level: McpPiiLevel): string | null {
  if (level === 'hidden') return null
  if (level === 'open') return value
  const trimmed = value.trim()
  const first = trimmed[0]
  return first ? `${first}***` : '***'
}

function redactId(value: string, level: McpPiiLevel): string | null {
  if (level === 'hidden') return null
  if (level === 'open') return value
  return value.length <= 4 ? '***' : `…${value.slice(-4)}`
}

/** Read-only projection: hidden keys disappear, mask replaces, open is unchanged. */
export function applyMcpPii(value: unknown, policy: McpPiiPolicy): unknown {
  if (typeof value === 'string') return redactString(value, policy)
  if (Array.isArray(value)) return value.map((item) => applyMcpPii(item, policy))
  if (!value || typeof value !== 'object') return value
  const result: Record<string, unknown> = {}
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const field = fieldOfKey(key)
    if (!field) {
      result[key] = applyMcpPii(nested, policy)
      continue
    }
    const level = policy[field]
    if (level === 'hidden') continue
    if (typeof nested === 'string') {
      if (field === 'name') {
        const name = redactName(nested, level)
        if (name !== null) result[key] = name
        continue
      }
      if (field === 'contactId') {
        const id = redactId(nested, level)
        if (id !== null) result[key] = id
        continue
      }
      result[key] = level === 'open' ? nested : redactString(nested, policy)
      continue
    }
    result[key] = applyMcpPii(nested, policy)
  }
  return result
}

export function mcpPiiAuditDetails(policy: McpPiiPolicy): Record<string, string> {
  return {
    piiEmail: policy.email,
    piiPhone: policy.phone,
    piiName: policy.name,
    piiNotes: policy.notes,
    piiContactId: policy.contactId,
  }
}
