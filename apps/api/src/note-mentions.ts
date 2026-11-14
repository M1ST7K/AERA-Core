import { workspaceRoleHasPermission } from '@aera/domain'
import type { AeraDatabase } from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import { sql } from 'drizzle-orm'
import type { NotificationCenter } from './notifications'

/**
 * @mentions in notes and comments, the way Kommo, HubSpot and Pipedrive notify a colleague.
 * A mention is written into the note body as `@[Name](user:<userId>)`, so it survives edits,
 * exports and the AI reading the note, and needs no table of its own.
 */
const MENTION = /@\[([^\]\n]{1,80})\]\(user:([A-Za-z0-9_-]{1,80})\)/g
export const MENTION_LIMIT = 20

export function parseMentions(body: string): string[] {
  const ids = new Set<string>()
  for (const match of body.matchAll(MENTION)) {
    ids.add(match[2]!)
    if (ids.size >= MENTION_LIMIT) break
  }
  return [...ids]
}

/** The note as a person reads it: `@[Anna](user:u1)` becomes `@Anna`. */
export function mentionPlainText(body: string): string {
  return body.replace(MENTION, (_all, name: string) => `@${name}`)
}

export type NoteMentionEvent = {
  workspaceId: string
  authorId: string
  noteId: string
  body: string
  /** What the note is attached to: deals, clients, companies. */
  targets: Array<{ entityType: string; entityId: string }>
}

type Notifier = (event: NoteMentionEvent) => Promise<number>
let notifier: Notifier | null = null

/** Wired once at start-up, where the notification centre lives. */
export function configureNoteMentionNotifier(next: Notifier | null) {
  notifier = next
}

/** Never fails the note itself: a lost notice is logged, the note is already saved. */
export async function notifyNoteMentions(event: NoteMentionEvent): Promise<number> {
  if (!notifier || parseMentions(event.body).length === 0) return 0
  try {
    return await notifier(event)
  } catch (error) {
    console.error(
      '[note-mentions] notify failed:',
      error instanceof Error ? error.message : 'unknown',
    )
    return 0
  }
}

const PAGE: Record<string, string> = {
  deal: 'deals',
  contact: 'people',
  company: 'organizations',
}

function rows<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}

async function recordName(db: AeraDatabase, workspaceId: string, type: string, id: string) {
  const query =
    type === 'deal'
      ? sql`SELECT name FROM crm_deals WHERE workspace_id = ${workspaceId} AND id = ${id}`
      : type === 'company'
        ? sql`SELECT name FROM crm_companies WHERE workspace_id = ${workspaceId} AND id = ${id}`
        : type === 'contact'
          ? sql`SELECT trim(concat_ws(' ', first_name, last_name)) AS name, email, phone
                FROM crm_contacts WHERE workspace_id = ${workspaceId} AND id = ${id}`
          : null
  if (!query) return null
  const row = rows<{ name?: string | null; email?: string | null; phone?: string | null }>(
    await db.execute(query),
  )[0]
  const name = [row?.name, row?.email, row?.phone].find((value) => value && value.trim())
  return name ? name.trim().slice(0, 120) : null
}

async function displayName(db: AeraDatabase, userId: string) {
  const row = rows<{ display_name?: string | null }>(
    await db.execute(sql`SELECT display_name FROM users WHERE id = ${userId}`),
  )[0]
  return row?.display_name?.trim().slice(0, 80) || null
}

/**
 * Notifies every mentioned colleague once per note (the dedup key holds the note id), so editing
 * a note only reaches people who were added. The author, people outside the workspace and people
 * who may not read notes are skipped silently: a mention is never a way to leak a deal.
 */
export function noteMentionNotifier(options: {
  db: AeraDatabase
  tenantStore: TenantStore
  center: NotificationCenter
}): Notifier {
  return async (event) => {
    const target = event.targets.find((item) => PAGE[item.entityType]) ?? null
    const ids = parseMentions(event.body).filter((id) => id !== event.authorId)
    if (ids.length === 0) return 0
    const repo = await options.tenantStore.forWorkspace(event.workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active') return 0
    const ru = !workspace.locale || workspace.locale.startsWith('ru')
    const [author, subject] = await Promise.all([
      displayName(options.db, event.authorId),
      target ? recordName(options.db, event.workspaceId, target.entityType, target.entityId) : null,
    ])
    const who = author ?? (ru ? 'Коллега' : 'A colleague')
    const title = subject
      ? ru
        ? `${who} упоминает вас: ${subject}`
        : `${who} mentioned you: ${subject}`
      : ru
        ? `${who} упоминает вас в заметке`
        : `${who} mentioned you in a note`
    const text = mentionPlainText(event.body).replace(/\s+/g, ' ').trim()
    const body = text.length > 280 ? `${text.slice(0, 279)}…` : text
    const link = target
      ? `/records/${PAGE[target.entityType]}/${encodeURIComponent(target.entityId)}`
      : undefined
    let sent = 0
    for (const userId of ids) {
      const membership = (await options.tenantStore.listMemberships(userId)).find(
        (item) => item.workspaceId === event.workspaceId && item.status === 'active',
      )
      if (!membership || !workspaceRoleHasPermission(membership.role, 'notes.read')) continue
      if (
        await options.center.notify({
          userId,
          workspaceId: event.workspaceId,
          kind: 'mention',
          title: title.slice(0, 300),
          body,
          ...(link ? { link } : {}),
          dedupKey: `mention:${event.noteId}`,
          urgent: true,
        })
      )
        sent += 1
    }
    return sent
  }
}
