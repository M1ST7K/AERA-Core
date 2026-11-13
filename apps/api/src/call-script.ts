import { createHash, randomUUID } from 'node:crypto'
import type { WorkspacePermission, WorkspaceRole } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import type { ChecklistItem } from './call-utterances'
import { HttpError, jsonObject, type Env } from './http'
import { decodeImportBase64, docxText } from './work-bytes'

/**
 * The workspace's own call standard (feature 12): the client uploads its sales script and AERA
 * turns it into a checklist. Parsing is deterministic (numbered or bulleted lines, «Менеджер:» /
 * «Клиент:» prefixes, «(обязательно)» / «(необязательно)» markers), so the same script always
 * gives the same checklist; the owner can then edit the items. Every analysed call is scored on
 * it, with the reply that proves each item and who said it.
 */

export const CALL_SCRIPT_COLLECTION = 'call_script'
const SCRIPT_ID = 'default'
const MAX_ITEMS = 40
const MAX_SCRIPT_CHARS = 40_000

export type CallScript = {
  title: string
  source: 'upload' | 'manual'
  items: ChecklistItem[]
  scriptSha256: string | null
  updatedBy: string
  updatedAt: string
}

const BULLET = /^\s*(?:\d{1,2}[.)]|[-–—•*·▪✓☐□]|\[\s?\])\s*/
const SPEAKER_PREFIX =
  /^(менеджер|продавец|оператор|сотрудник|manager|agent|клиент|покупатель|client|customer)\s*[:—-]\s*/i
const OPTIONAL = /\((?:необязательно|по желанию|optional)\)|\[(?:необязательно|optional)\]/i
const REQUIRED = /\((?:обязательно|required)\)|\[(?:обязательно|required)\]/i
const SECTION = /^(этап|шаг|блок|stage|step)\s*\d*\s*[:.]?\s*$/i

const itemId = (text: string) =>
  `chk_${createHash('sha256').update(text.toLowerCase()).digest('hex').slice(0, 10)}`

/** Script text → checklist items. Lines that are headings or prose stay out. */
export function checklistFromScript(script: string): ChecklistItem[] {
  const lines = script
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const bulleted = lines.filter((line) => BULLET.test(line))
  // A script without list markers: every short sentence-like line is a step.
  const candidates = bulleted.length >= 2 ? bulleted : lines.filter((l) => l.length <= 200)
  const seen = new Set<string>()
  const items: ChecklistItem[] = []
  for (const raw of candidates) {
    let text = raw.replace(BULLET, '').trim()
    let speaker: ChecklistItem['speaker'] = 'manager'
    const prefix = SPEAKER_PREFIX.exec(text)
    if (prefix) {
      speaker = /клиент|покупатель|client|customer/i.test(prefix[1]!) ? 'client' : 'manager'
      text = text.slice(prefix[0].length).trim()
    }
    const required = !OPTIONAL.test(text) || REQUIRED.test(text)
    text = text.replace(OPTIONAL, '').replace(REQUIRED, '').replace(/\s+/g, ' ').trim()
    if (text.length < 3 || SECTION.test(text) || text.endsWith(':')) continue
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    items.push({ id: itemId(text), text: text.slice(0, 200), speaker, required })
    if (items.length >= MAX_ITEMS) break
  }
  return items
}

export function parseChecklistItems(value: unknown): ChecklistItem[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ITEMS)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { items: 'INVALID' })
  const seen = new Set<string>()
  return value.map((raw) => {
    const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const text = typeof r['text'] === 'string' ? r['text'].replace(/\s+/g, ' ').trim() : ''
    if (text.length < 3 || text.length > 200)
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { items: 'INVALID' })
    const id =
      typeof r['id'] === 'string' && /^chk_[A-Za-z0-9]{4,40}$/.test(r['id'])
        ? r['id']
        : itemId(text)
    if (seen.has(id))
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { items: 'DUPLICATE' })
    seen.add(id)
    const speaker = r['speaker'] === 'client' || r['speaker'] === 'any' ? r['speaker'] : 'manager'
    return { id, text, speaker, required: r['required'] !== false }
  })
}

export async function loadCallScript(
  repo: Pick<WorkspaceRepository, 'getWorkspaceDocument'>,
): Promise<CallScript | null> {
  try {
    const doc = (await repo.getWorkspaceDocument(CALL_SCRIPT_COLLECTION, SCRIPT_ID))?.doc
    if (!doc || !Array.isArray(doc['items'])) return null
    return doc as unknown as CallScript
  } catch {
    return null
  }
}

/** Script text from an upload: plain text / Markdown, or a .docx file. */
export function scriptTextOf(body: Record<string, unknown>): {
  text: string
  sha256: string | null
} {
  if (typeof body['text'] === 'string') {
    const text = body['text']
    if (!text.trim() || text.length > MAX_SCRIPT_CHARS)
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { text: 'INVALID' })
    return { text, sha256: createHash('sha256').update(text).digest('hex') }
  }
  let bytes: Buffer
  try {
    bytes = decodeImportBase64(body['file'])
  } catch {
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { file: 'INVALID' })
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  let text: string
  if (body['format'] === 'docx') {
    try {
      text = docxText(bytes)
    } catch {
      throw new HttpError(422, 'SCRIPT_FILE_UNREADABLE', 'errors.validation')
    }
  } else text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  if (!text.trim()) throw new HttpError(422, 'SCRIPT_FILE_UNREADABLE', 'errors.validation')
  return { text: text.slice(0, MAX_SCRIPT_CHARS), sha256 }
}

type Access = (
  c: Context<Env>,
  permission?: WorkspacePermission,
) => Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>

export function registerCallScriptRoutes(
  app: Hono<Env>,
  deps: { access: Access; now: () => Date },
) {
  const base = '/workspaces/:workspaceId/call-script'

  app.get(base, async (c) => {
    const { repo } = await deps.access(c, 'records.read')
    return c.json({ script: await loadCallScript(repo) })
  })

  /** Preview: script → checklist, nothing saved. */
  app.post(`${base}/parse`, async (c) => {
    await deps.access(c, 'sales.manage')
    const { text } = scriptTextOf(await jsonObject(c))
    const items = checklistFromScript(text)
    return c.json({ items })
  })

  app.put(base, async (c) => {
    const { repo } = await deps.access(c, 'sales.manage')
    const body = await jsonObject(c)
    const at = deps.now().toISOString()
    let items: ChecklistItem[]
    let sha256: string | null = null
    let source: CallScript['source'] = 'manual'
    if (body['items'] !== undefined) items = parseChecklistItems(body['items'])
    else {
      const parsed = scriptTextOf(body)
      items = checklistFromScript(parsed.text)
      sha256 = parsed.sha256
      source = 'upload'
      if (items.length === 0) throw new HttpError(422, 'SCRIPT_NO_STEPS', 'errors.validation')
    }
    const title =
      typeof body['title'] === 'string' && body['title'].trim()
        ? body['title'].trim().slice(0, 120)
        : 'Стандарт звонка'
    const script: CallScript = {
      title,
      source,
      items,
      scriptSha256: sha256,
      updatedBy: c.get('userId'),
      updatedAt: at,
    }
    await repo.putWorkspaceDocument({
      workspaceId: repo.workspaceId,
      collection: CALL_SCRIPT_COLLECTION,
      id: SCRIPT_ID,
      doc: script as unknown as Record<string, unknown>,
      createdAt: at,
      updatedAt: at,
    })
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId: c.get('userId'),
      action: 'call_script_changed',
      targetType: 'call_script',
      targetId: SCRIPT_ID,
      at,
      details: { items: items.length, source },
    })
    return c.json({ script })
  })

  app.delete(base, async (c) => {
    const { repo } = await deps.access(c, 'sales.manage')
    await repo.deleteWorkspaceDocument(CALL_SCRIPT_COLLECTION, SCRIPT_ID)
    return c.body(null, 204)
  })
}
