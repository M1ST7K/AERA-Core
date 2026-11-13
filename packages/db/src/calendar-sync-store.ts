import type { StoredConnectorCredential } from '@aera/ingestion'
import { and, asc, eq, gt, inArray, lt } from 'drizzle-orm'
import type { AeraDatabase } from './index'
import {
  calendarBusyBlocks,
  calendarBusySources,
  calendarFeeds,
  calendarPushItems,
} from './calendar-schema'

export const CALENDAR_BUSY_PROVIDERS = ['google', 'outlook', 'apple', 'yandex', 'other'] as const
export type CalendarBusyProvider = (typeof CALENDAR_BUSY_PROVIDERS)[number]

export type CalendarFeed = {
  workspaceId: string
  ownerUserId: string
  tokenHash: string
  credential: StoredConnectorCredential
  createdAt: string
}

export type CalendarBusySource = {
  id: string
  workspaceId: string
  ownerUserId: string
  provider: CalendarBusyProvider
  /** ics: read-only secret link; caldav: two-way (AERA meetings written in, busy time read out). */
  kind: 'ics' | 'caldav'
  label: string
  credential: StoredConnectorCredential
  status: 'active' | 'error'
  lastError: string | null
  lastSyncAt: string | null
  blockCount: number
  createdAt: string
}

export type CalendarBusyBlock = { startsAt: string; endsAt: string }

/** One AERA meeting as written into an outside calendar. */
export type CalendarPushItem = {
  sourceId: string
  workspaceId: string
  eventId: string
  href: string
  etag: string | null
  /** Hash of what was written, so an unchanged meeting is not written again. */
  fingerprint: string
  updatedAt: string
}

export interface CalendarSyncStore {
  getFeed(workspaceId: string, ownerUserId: string): Promise<CalendarFeed | null>
  feedByTokenHash(tokenHash: string): Promise<CalendarFeed | null>
  /** Replaces the owner's feed (a new link turns the old one off). */
  saveFeed(feed: CalendarFeed): Promise<void>
  deleteFeed(workspaceId: string, ownerUserId: string): Promise<void>
  listSources(workspaceId: string, ownerUserId?: string): Promise<CalendarBusySource[]>
  /** Every source, for the background refresh. */
  allSources(limit: number): Promise<CalendarBusySource[]>
  getSource(workspaceId: string, id: string): Promise<CalendarBusySource | null>
  saveSource(source: CalendarBusySource): Promise<void>
  deleteSource(workspaceId: string, id: string): Promise<void>
  replaceBlocks(source: CalendarBusySource, blocks: readonly CalendarBusyBlock[]): Promise<void>
  /** Busy blocks overlapping [from, to) for these owners, oldest first. */
  listBlocks(
    workspaceId: string,
    ownerUserIds: readonly string[] | undefined,
    from: string,
    to: string,
  ): Promise<Array<CalendarBusyBlock & { ownerUserId: string; sourceId: string }>>
  listPushItems(sourceId: string): Promise<CalendarPushItem[]>
  savePushItem(item: CalendarPushItem): Promise<void>
  deletePushItem(sourceId: string, eventId: string): Promise<void>
}

const clone = <T>(value: T): T => structuredClone(value)

export class MemoryCalendarSyncStore implements CalendarSyncStore {
  private readonly feeds = new Map<string, CalendarFeed>()
  private readonly sources = new Map<string, CalendarBusySource>()
  private readonly blocks = new Map<string, Array<CalendarBusyBlock>>()
  private readonly pushed = new Map<string, Map<string, CalendarPushItem>>()

  async getFeed(workspaceId: string, ownerUserId: string) {
    const feed = this.feeds.get(`${workspaceId}\u0000${ownerUserId}`)
    return feed ? clone(feed) : null
  }
  async feedByTokenHash(tokenHash: string) {
    const feed = [...this.feeds.values()].find((item) => item.tokenHash === tokenHash)
    return feed ? clone(feed) : null
  }
  async saveFeed(feed: CalendarFeed) {
    this.feeds.set(`${feed.workspaceId}\u0000${feed.ownerUserId}`, clone(feed))
  }
  async deleteFeed(workspaceId: string, ownerUserId: string) {
    this.feeds.delete(`${workspaceId}\u0000${ownerUserId}`)
  }
  async listSources(workspaceId: string, ownerUserId?: string) {
    return [...this.sources.values()]
      .filter(
        (item) =>
          item.workspaceId === workspaceId && (!ownerUserId || item.ownerUserId === ownerUserId),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(clone)
  }
  async allSources(limit: number) {
    return [...this.sources.values()].slice(0, limit).map(clone)
  }
  async getSource(workspaceId: string, id: string) {
    const source = this.sources.get(id)
    return source && source.workspaceId === workspaceId ? clone(source) : null
  }
  async saveSource(source: CalendarBusySource) {
    this.sources.set(source.id, clone(source))
  }
  async deleteSource(workspaceId: string, id: string) {
    if (this.sources.get(id)?.workspaceId !== workspaceId) return
    this.sources.delete(id)
    this.blocks.delete(id)
    this.pushed.delete(id)
  }
  async replaceBlocks(source: CalendarBusySource, blocks: readonly CalendarBusyBlock[]) {
    this.blocks.set(source.id, blocks.map(clone))
  }
  async listBlocks(
    workspaceId: string,
    ownerUserIds: readonly string[] | undefined,
    from: string,
    to: string,
  ) {
    const out: Array<CalendarBusyBlock & { ownerUserId: string; sourceId: string }> = []
    for (const source of this.sources.values()) {
      if (source.workspaceId !== workspaceId) continue
      if (ownerUserIds && !ownerUserIds.includes(source.ownerUserId)) continue
      for (const block of this.blocks.get(source.id) ?? [])
        if (
          Date.parse(block.startsAt) < Date.parse(to) &&
          Date.parse(block.endsAt) > Date.parse(from)
        )
          out.push({ ...block, ownerUserId: source.ownerUserId, sourceId: source.id })
    }
    return out.sort((a, b) => a.startsAt.localeCompare(b.startsAt))
  }
  async listPushItems(sourceId: string) {
    return [...(this.pushed.get(sourceId)?.values() ?? [])].map(clone)
  }
  async savePushItem(item: CalendarPushItem) {
    if (!this.sources.has(item.sourceId)) return
    const items = this.pushed.get(item.sourceId) ?? new Map<string, CalendarPushItem>()
    items.set(item.eventId, clone(item))
    this.pushed.set(item.sourceId, items)
  }
  async deletePushItem(sourceId: string, eventId: string) {
    this.pushed.get(sourceId)?.delete(eventId)
  }
}

const iso = (value: string) => new Date(value).toISOString()

const sourceRow = (row: typeof calendarBusySources.$inferSelect): CalendarBusySource => ({
  ...row,
  provider: (CALENDAR_BUSY_PROVIDERS as readonly string[]).includes(row.provider)
    ? (row.provider as CalendarBusyProvider)
    : 'other',
  kind: row.kind === 'caldav' ? 'caldav' : 'ics',
  status: row.status === 'error' ? 'error' : 'active',
  lastSyncAt: row.lastSyncAt ? iso(row.lastSyncAt) : null,
  createdAt: iso(row.createdAt),
})

const feedRow = (row: typeof calendarFeeds.$inferSelect): CalendarFeed => ({
  ...row,
  createdAt: iso(row.createdAt),
})

export class DrizzleCalendarSyncStore implements CalendarSyncStore {
  constructor(private readonly db: AeraDatabase) {}

  async getFeed(workspaceId: string, ownerUserId: string) {
    const [row] = await this.db
      .select()
      .from(calendarFeeds)
      .where(
        and(eq(calendarFeeds.workspaceId, workspaceId), eq(calendarFeeds.ownerUserId, ownerUserId)),
      )
      .limit(1)
    return row ? feedRow(row) : null
  }

  async feedByTokenHash(tokenHash: string) {
    const [row] = await this.db
      .select()
      .from(calendarFeeds)
      .where(eq(calendarFeeds.tokenHash, tokenHash))
      .limit(1)
    return row ? feedRow(row) : null
  }

  async saveFeed(feed: CalendarFeed) {
    const { workspaceId: _workspace, ownerUserId: _owner, ...rest } = feed
    await this.db
      .insert(calendarFeeds)
      .values(feed)
      .onConflictDoUpdate({
        target: [calendarFeeds.workspaceId, calendarFeeds.ownerUserId],
        set: rest,
      })
  }

  async deleteFeed(workspaceId: string, ownerUserId: string) {
    await this.db
      .delete(calendarFeeds)
      .where(
        and(eq(calendarFeeds.workspaceId, workspaceId), eq(calendarFeeds.ownerUserId, ownerUserId)),
      )
  }

  async listSources(workspaceId: string, ownerUserId?: string) {
    const rows = await this.db
      .select()
      .from(calendarBusySources)
      .where(
        ownerUserId
          ? and(
              eq(calendarBusySources.workspaceId, workspaceId),
              eq(calendarBusySources.ownerUserId, ownerUserId),
            )
          : eq(calendarBusySources.workspaceId, workspaceId),
      )
      .orderBy(asc(calendarBusySources.createdAt))
      .limit(200)
    return rows.map(sourceRow)
  }

  async allSources(limit: number) {
    const rows = await this.db
      .select()
      .from(calendarBusySources)
      .orderBy(asc(calendarBusySources.lastSyncAt))
      .limit(limit)
    return rows.map(sourceRow)
  }

  async getSource(workspaceId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(calendarBusySources)
      .where(and(eq(calendarBusySources.workspaceId, workspaceId), eq(calendarBusySources.id, id)))
      .limit(1)
    return row ? sourceRow(row) : null
  }

  async saveSource(source: CalendarBusySource) {
    const { id: _id, ...rest } = source
    await this.db
      .insert(calendarBusySources)
      .values(source)
      .onConflictDoUpdate({ target: calendarBusySources.id, set: rest })
  }

  async deleteSource(workspaceId: string, id: string) {
    await this.db
      .delete(calendarBusySources)
      .where(and(eq(calendarBusySources.workspaceId, workspaceId), eq(calendarBusySources.id, id)))
  }

  async replaceBlocks(source: CalendarBusySource, blocks: readonly CalendarBusyBlock[]) {
    await this.db.transaction(async (tx) => {
      await tx.delete(calendarBusyBlocks).where(eq(calendarBusyBlocks.sourceId, source.id))
      for (let i = 0; i < blocks.length; i += 500)
        await tx.insert(calendarBusyBlocks).values(
          blocks.slice(i, i + 500).map((block) => ({
            sourceId: source.id,
            workspaceId: source.workspaceId,
            ownerUserId: source.ownerUserId,
            startsAt: block.startsAt,
            endsAt: block.endsAt,
          })),
        )
    })
  }

  async listBlocks(
    workspaceId: string,
    ownerUserIds: readonly string[] | undefined,
    from: string,
    to: string,
  ) {
    if (ownerUserIds && ownerUserIds.length === 0) return []
    const rows = await this.db
      .select()
      .from(calendarBusyBlocks)
      .where(
        and(
          eq(calendarBusyBlocks.workspaceId, workspaceId),
          ...(ownerUserIds ? [inArray(calendarBusyBlocks.ownerUserId, [...ownerUserIds])] : []),
          lt(calendarBusyBlocks.startsAt, to),
          gt(calendarBusyBlocks.endsAt, from),
        ),
      )
      .orderBy(asc(calendarBusyBlocks.startsAt))
      .limit(5000)
    return rows.map((row) => ({
      startsAt: iso(row.startsAt),
      endsAt: iso(row.endsAt),
      ownerUserId: row.ownerUserId,
      sourceId: row.sourceId,
    }))
  }

  async listPushItems(sourceId: string) {
    const rows = await this.db
      .select()
      .from(calendarPushItems)
      .where(eq(calendarPushItems.sourceId, sourceId))
      .limit(5000)
    return rows.map((row) => ({ ...row, updatedAt: iso(row.updatedAt) }))
  }

  async savePushItem(item: CalendarPushItem) {
    const { sourceId: _source, eventId: _event, ...rest } = item
    await this.db
      .insert(calendarPushItems)
      .values(item)
      .onConflictDoUpdate({
        target: [calendarPushItems.sourceId, calendarPushItems.eventId],
        set: rest,
      })
  }

  async deletePushItem(sourceId: string, eventId: string) {
    await this.db
      .delete(calendarPushItems)
      .where(and(eq(calendarPushItems.sourceId, sourceId), eq(calendarPushItems.eventId, eventId)))
  }
}
