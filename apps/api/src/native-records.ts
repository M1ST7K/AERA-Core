import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import {
  listAll,
  NATIVE_IMPORT_ROW_LIMIT,
  NATIVE_IMPORT_FIELDS,
  NATIVE_ORIGINS,
  NativeRecordFailure,
  type NativeRecordLimits,
  nativeBulkAction,
  normalizePhone,
  workspaceRoleHasPermission,
  type NativeCommand,
  type NativeCommandContext,
  type NativeListQuery,
  type NativeObject,
  type NativeOrigin,
  type NativeRecordsResult,
  type NativeRelated,
  type WorkspaceRole,
} from '@aera/domain'
import type {
  DealAutomationEvent,
  DealAutomationPort,
  DealAutomationSnapshot,
  AeraDatabase,
  MailStore,
  NativeRecordsStore,
} from '@aera/db'
import { sql } from 'drizzle-orm'
import type { Context, Hono } from 'hono'
import {
  AskCrmActionError,
  createAskCrmActions,
  parseAskCrmIntent,
  type AskCrmContext,
  type AskCrmProposal,
} from './ask-crm-actions'
import { bearer, HttpError, jsonObject, type Env } from './http'
import {
  decodeImportBase64,
  encodeTable,
  isLegacyXls,
  mapRows,
  parseCsv,
  parseXlsx,
} from './work-bytes'
import type { TeamTenantStore } from './team'

const IDEMPOTENCY = /^[A-Za-z0-9_-]{8,200}$/
const OBJECTS = {
  contacts: 'contact',
  companies: 'company',
  deals: 'deal',
  pipelines: 'pipeline',
  properties: 'property',
} as const

export type NativeRecordRoutesDeps = {
  auth: AuthService
  store: TeamTenantStore
  records: NativeRecordsStore
  now?: () => Date
  /** The plan's record limits (AERA 2.0 list), or null when none apply. */
  recordLimits?: (workspaceId: string, at: Date) => Promise<NativeRecordLimits | null>
  /** Starts deal workflows after a person or an integration changes a deal. */
  dealEvents?: () => ((workspaceId: string, event: DealAutomationEvent) => Promise<unknown>) | null
  /** «Неразобранное»: letters and calls from people who are not clients yet. */
  unsorted?: {
    mail: MailStore
    /** The client with this phone or e-mail, if one exists. */
    findContact: (
      workspaceId: string,
      match: { phoneKey?: string; email?: string },
    ) => Promise<string | null>
  }
}

/** Finds a live CRM client by e-mail or by the last ten digits of the phone, however it is typed. */
export function crmContactFinder(
  db: AeraDatabase,
): NonNullable<NativeRecordRoutesDeps['unsorted']>['findContact'] {
  return async (workspaceId, match) => {
    const where = match.email
      ? sql`lower(email) = ${match.email.toLowerCase()}`
      : sql`right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${(match.phoneKey ?? '').slice(-10)}`
    const result = (await db.execute(sql`
      SELECT id FROM crm_contacts
      WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL AND ${where}
      ORDER BY updated_at DESC LIMIT 1`)) as unknown
    const rows = Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])
    const id = (rows[0] as { id?: unknown } | undefined)?.id
    return typeof id === 'string' ? id : null
  }
}

const UNSORTED_DAYS = 30
const UNSORTED_GROUPS = 100
const UNSORTED_KEY = /^(phone:\d{10,15}|email:[^\s@]{1,64}@[^\s@]{1,190})$/

/** Actor on deal changes a workflow makes; it is not a member, so it can never own a record. */
export const NATIVE_AUTOMATION_ACTOR = 'system:automation'

/**
 * The CRM's own deals as workflows see them. Reads and changes go through the same reducer as
 * people's edits, so a workflow cannot do what a person could not, and every change is audited.
 */
export function nativeDealAutomation(
  records: NativeRecordsStore,
  store: TeamTenantStore,
  now: () => Date = () => new Date(),
): DealAutomationPort {
  const context = async (workspaceId: string, route: string): Promise<NativeCommandContext> => {
    const repo = await store.forWorkspace(workspaceId)
    const members = (await repo.listTeamMemberships())
      .filter((item) => item.status === 'active')
      .map((item) => item.userId)
    return {
      now: now().toISOString(),
      actorId: NATIVE_AUTOMATION_ACTOR,
      origin: 'workflow',
      confirmed: false,
      correlationId: null,
      idempotencyKey: null,
      route,
      bodyHash: '',
      activeMemberIds: members,
      allocateId: (prefix) => `${prefix}_${randomBytes(9).toString('base64url')}`,
    }
  }
  const get = async (workspaceId: string, dealId: string) => {
    try {
      const result = await records.run(
        workspaceId,
        { type: 'get', object: 'deal', id: dealId },
        await context(workspaceId, 'automation read deal'),
      )
      const body = result.body as Record<string, unknown>
      return body.deletedAt ? null : body
    } catch (error) {
      if (error instanceof NativeRecordFailure) return null
      throw error
    }
  }
  return {
    async read(workspaceId, dealId): Promise<DealAutomationSnapshot | null> {
      const body = await get(workspaceId, dealId)
      if (!body) return null
      const linked = (body.linked ?? {}) as {
        contact?: { name?: string; email?: string | null; phone?: string | null } | null
        company?: { name?: string } | null
      }
      const text = (value: unknown) => (typeof value === 'string' ? value : null)
      const contactEmail = text(linked.contact?.email)
      const subject: Record<string, string | number | boolean | null | string[]> = {}
      // Custom fields first, so a field named like a built-in one cannot hide the real value.
      for (const value of (body.properties as Array<{ key: string; value: unknown }>) ?? []) {
        const raw = value.value
        if (
          typeof raw === 'string' ||
          typeof raw === 'number' ||
          typeof raw === 'boolean' ||
          raw === null
        )
          subject[value.key] = raw
        else if (Array.isArray(raw)) subject[value.key] = raw.map(String)
      }
      Object.assign(subject, {
        recordType: 'deal',
        name: text(body.name),
        pipelineId: text(body.pipelineId),
        stageId: text(body.stageId),
        ownerId: text(body.ownerId),
        amountMinor: typeof body.amountMinor === 'number' ? body.amountMinor : null,
        currency: text(body.currency),
        closeDate: text(body.closeDate),
        lostReason: text(body.lostReason),
        tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
        contactName: text(linked.contact?.name),
        contactPhone: text(linked.contact?.phone),
        companyName: text(linked.company?.name),
        email: contactEmail,
      })
      return { subject, ownerId: text(body.ownerId), contactEmail }
    },
    async patch(workspaceId, dealId, patch) {
      const body = await get(workspaceId, dealId)
      if (!body) return 'not_found'
      try {
        await records.run(
          workspaceId,
          { type: 'update', object: 'deal', id: dealId, body: { ...patch, version: body.version } },
          await context(workspaceId, 'automation update deal'),
        )
        return 'ok'
      } catch (error) {
        if (error instanceof NativeRecordFailure)
          return error.kind === 'not_found' ? 'not_found' : 'invalid'
        throw error
      }
    },
  }
}

export function registerNativeRecordRoutes(app: Hono<Env>, deps: NativeRecordRoutesDeps) {
  const now = deps.now ?? (() => new Date())
  const requireUser = async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    return userId
  }
  const gate = async (
    c: Context<Env>,
    permission: 'records.read' | 'records.write' | 'records.delete',
  ) => {
    const actorId = await requireUser(c)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(actorId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active') {
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    }
    if (!workspaceRoleHasPermission(membership.role, permission)) {
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', undefined, permission)
    }
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active') {
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    }
    const members = (await repo.listTeamMemberships())
      .filter((item) => item.status === 'active')
      .map((item) => item.userId)
    const limits =
      permission !== 'records.read' && deps.recordLimits
        ? await deps.recordLimits(workspaceId, now())
        : null
    return { actorId, workspaceId, role: membership.role as WorkspaceRole, members, limits }
  }

  const run = async (
    c: Context<Env>,
    permission: 'records.read' | 'records.write' | 'records.delete',
    command: NativeCommand,
    options: { idempotent: boolean; body: Record<string, unknown> | null },
  ) => {
    const access = await gate(c, permission)
    const key = c.req.header('idempotency-key')
    if (options.idempotent && (!key || !IDEMPOTENCY.test(key))) {
      throw new HttpError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'errors.validation')
    }
    const ctx = contextFor(c, access, options)
    try {
      return answer(c, await deps.records.run(access.workspaceId, command, ctx))
    } catch (error) {
      if (error instanceof NativeRecordFailure) throw httpFailure(error)
      throw error
    }
  }

  const contextFor = (
    c: Context<Env>,
    access: Awaited<ReturnType<typeof gate>>,
    options: { idempotent: boolean; body: Record<string, unknown> | null },
  ): NativeCommandContext => {
    const key = c.req.header('idempotency-key')
    const origin = originOf(c, options.body)
    return {
      now: now().toISOString(),
      actorId: access.actorId,
      origin,
      confirmed: confirmed(c, options.body),
      correlationId: correlation(options.body),
      idempotencyKey: options.idempotent ? (key ?? null) : null,
      route: `${c.req.method} ${c.req.path}`,
      bodyHash: createHash('sha256')
        .update(JSON.stringify(options.body ?? {}))
        .digest('hex'),
      activeMemberIds: access.members,
      allocateId: (prefix) => `${prefix}_${randomBytes(9).toString('base64url')}`,
      limits: access.limits,
    }
  }

  /** The deal's stage before a change, or undefined when it cannot be read. */
  const dealStage = async (c: Context<Env>, id: string) => {
    if (!deps.dealEvents?.()) return undefined
    try {
      const access = await gate(c, 'records.read')
      const result = await deps.records.run(
        access.workspaceId,
        { type: 'get', object: 'deal', id },
        contextFor(c, access, { idempotent: false, body: null }),
      )
      const stageId = (result.body as { stageId?: unknown }).stageId
      return typeof stageId === 'string' ? stageId : null
    } catch {
      return undefined
    }
  }

  /**
   * Starts deal workflows after the change is saved. A failure here never undoes or fails the
   * change itself; changes a workflow made do not start workflows again.
   */
  const dealEvent = async (
    c: Context<Env>,
    body: Record<string, unknown> | null,
    event: DealAutomationEvent,
  ) => {
    const dispatch = deps.dealEvents?.()
    if (!dispatch || originOf(c, body) === 'workflow') return
    try {
      await dispatch(c.req.param('workspaceId') ?? '', event)
    } catch (error) {
      console.error('deal workflow dispatch failed', error instanceof Error ? error.message : error)
    }
  }

  /**
   * Calls for one record's feed, the way amoCRM and Pipedrive show them, over the last year:
   * calls logged against the record itself plus calls with the phone that belongs to it. A deal
   * uses its client's phone, a contact its own, a company the phones of its people.
   */
  const CALL_OWNERS = { deals: 'deal', contacts: 'contact', companies: 'company' } as const
  for (const [collection, object] of Object.entries(CALL_OWNERS)) {
    app.get(`/workspaces/:workspaceId/records/${collection}/:id/calls`, async (c) => {
      const access = await gate(c, 'records.read')
      if (!workspaceRoleHasPermission(access.role, 'sales.read')) return c.json({ items: [] })
      const id = c.req.param('id')
      const ctx = contextFor(c, access, { idempotent: false, body: null })
      const read = async (command: NativeCommand) => {
        try {
          return (await deps.records.run(access.workspaceId, command, ctx)).body as Record<
            string,
            unknown
          >
        } catch (error) {
          if (error instanceof NativeRecordFailure) throw httpFailure(error)
          throw error
        }
      }
      const detail = await read({ type: 'get', object, id })
      const phones: unknown[] = []
      if (object === 'deal') {
        const linked = detail.linked as { contact?: { phone?: unknown } | null } | undefined
        phones.push(linked?.contact?.phone)
      } else if (object === 'contact') {
        phones.push(detail.phone)
      } else {
        const people = await read({
          type: 'list',
          object: 'contact',
          query: {
            limit: 100,
            cursor: null,
            sort: null,
            q: '',
            ownerId: null,
            pipelineId: null,
            stageId: null,
            companyId: id,
            contactId: null,
            tag: null,
            archived: null,
            deleted: false,
            viewId: null,
          },
        })
        for (const row of (people.items as Array<{ phone?: unknown }> | undefined) ?? [])
          phones.push(row.phone)
      }
      const phoneKeys = new Set(
        phones.map((phone) => normalizePhone(phone ?? null)).filter((key) => key !== null),
      )
      const since = new Date(now().getTime() - 365 * 86_400_000).toISOString()
      const repo = await deps.store.forWorkspace(access.workspaceId)
      const documents = await repo.runSales((writer) =>
        listAll(writer, {
          kind: 'call',
          status: null,
          ownerId: null,
          subjectType: null,
          subjectId: null,
          q: null,
          periodStart: since,
          periodEnd: null,
          cursor: null,
          limit: 50,
        }),
      )
      const items = documents
        .flatMap((doc) => (doc.kind === 'call' ? [doc] : []))
        .filter(
          (doc) =>
            (doc.subjectType === object && doc.subjectId === id) ||
            (doc.phoneKey !== null && phoneKeys.has(doc.phoneKey)),
        )
        .sort((a, b) => (b.occurredAt ?? '').localeCompare(a.occurredAt ?? ''))
        .slice(0, 50)
        .map((doc) => ({
          id: doc.id,
          direction: doc.direction,
          outcome: doc.outcome,
          durationSeconds: doc.durationSeconds,
          occurredAt: doc.occurredAt,
          ownerId: doc.ownerId,
          source: doc.source,
        }))
      return c.json({ items })
    })
  }

  /**
   * «Неразобранное», like Kommo's: calls and letters from people who are not clients yet, one
   * row per phone or address. Taking one makes the client (and, if asked, a deal) and links the
   * letters; ignoring one hides the caller or sender for good and forgets their letters.
   */
  if (deps.unsorted) {
    const unsorted = deps.unsorted
    app.get('/workspaces/:workspaceId/unsorted', async (c) => {
      const access = await gate(c, 'records.read')
      const since = new Date(now().getTime() - UNSORTED_DAYS * 86_400_000).toISOString()
      const dismissed = await unsorted.mail.listDismissed(access.workspaceId)
      type Row = {
        key: string
        kind: 'email' | 'call'
        email: string | null
        phone: string | null
        name: string | null
        count: number
        missed: number
        lastAt: string
        subject: string | null
        preview: string | null
      }
      const rows = new Map<string, Row>()
      for (const message of await unsorted.mail.listUnsorted(access.workspaceId, since, 500)) {
        const email = message.fromAddress.toLowerCase()
        const key = `email:${email}`
        if (dismissed.has(key)) continue
        const row = rows.get(key)
        if (row) {
          row.count += 1
          row.name ??= message.fromName
          continue
        }
        if (rows.size >= UNSORTED_GROUPS) continue
        rows.set(key, {
          key,
          kind: 'email',
          email,
          phone: null,
          name: message.fromName,
          count: 1,
          missed: 0,
          lastAt: message.sentAt,
          subject: message.subject || null,
          preview: message.body.replace(/\s+/g, ' ').trim().slice(0, 240) || null,
        })
      }
      if (workspaceRoleHasPermission(access.role, 'sales.read')) {
        const repo = await deps.store.forWorkspace(access.workspaceId)
        const documents = await repo.runSales((writer) =>
          listAll(writer, {
            kind: 'call',
            status: null,
            ownerId: null,
            subjectType: null,
            subjectId: null,
            q: null,
            periodStart: since,
            periodEnd: null,
            cursor: null,
            limit: 50,
          }),
        )
        const calls = documents
          .flatMap((doc) => (doc.kind === 'call' ? [doc] : []))
          .filter(
            (doc) =>
              doc.direction === 'inbound' &&
              doc.phoneKey &&
              !['deal', 'contact', 'company'].includes(doc.subjectType ?? ''),
          )
          .sort((a, b) => (b.occurredAt ?? '').localeCompare(a.occurredAt ?? ''))
        for (const call of calls) {
          const key = `phone:${call.phoneKey}`
          if (dismissed.has(key)) continue
          const missed = call.outcome === 'missed' ? 1 : 0
          const row = rows.get(key)
          if (row) {
            row.count += 1
            row.missed += missed
            continue
          }
          if (rows.size >= UNSORTED_GROUPS * 2) continue
          rows.set(key, {
            key,
            kind: 'call',
            email: null,
            phone: `+${call.phoneKey}`,
            name: null,
            count: 1,
            missed,
            lastAt: call.occurredAt ?? since,
            subject: null,
            preview: null,
          })
        }
      }
      // Someone may have become a client since: their letters are linked, the row goes away.
      const items: Row[] = []
      for (const row of rows.values()) {
        const contactId = await unsorted.findContact(
          access.workspaceId,
          row.kind === 'email' ? { email: row.email! } : { phoneKey: row.phone!.slice(1) },
        )
        if (!contactId) {
          items.push(row)
          continue
        }
        if (row.kind === 'email')
          await unsorted.mail.assignSender(access.workspaceId, row.email!, {
            contactId,
            dealId: null,
          })
      }
      items.sort((a, b) => b.lastAt.localeCompare(a.lastAt))
      c.header('Cache-Control', 'no-store, private')
      return c.json({ items })
    })

    const keyOf = (body: Record<string, unknown>) => {
      const key = body['key']
      if (typeof key !== 'string' || !UNSORTED_KEY.test(key))
        throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { key: 'INVALID' })
      return key
    }

    app.post('/workspaces/:workspaceId/unsorted/accept', async (c) => {
      const body = await jsonObject(c)
      const key = keyOf(body)
      const access = await gate(c, 'records.write')
      const ctx = contextFor(c, access, { idempotent: false, body })
      const create = async (object: 'contact' | 'deal', input: Record<string, unknown>) => {
        try {
          const result = await deps.records.run(
            access.workspaceId,
            { type: 'create', object, body: input },
            ctx,
          )
          return String((result.body as { id?: unknown }).id ?? '')
        } catch (error) {
          if (error instanceof NativeRecordFailure) throw httpFailure(error)
          throw error
        }
      }
      const [kind, value] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)]
      const existing = await unsorted.findContact(
        access.workspaceId,
        kind === 'email' ? { email: value } : { phoneKey: value },
      )
      const rawName = typeof body['name'] === 'string' ? body['name'].trim().slice(0, 200) : ''
      const contactId =
        existing ??
        (await create('contact', {
          displayName: rawName || (kind === 'email' ? value : `+${value}`),
          ...(kind === 'email' ? { email: value } : { phone: `+${value}` }),
        }))
      const deal =
        body['deal'] && typeof body['deal'] === 'object' && !Array.isArray(body['deal'])
          ? (body['deal'] as Record<string, unknown>)
          : null
      const dealId = deal
        ? await create('deal', {
            name:
              typeof deal['name'] === 'string' && deal['name'].trim()
                ? deal['name'].trim().slice(0, 200)
                : `Обращение: ${rawName || (kind === 'email' ? value : `+${value}`)}`.slice(0, 200),
            pipelineId: deal['pipelineId'],
            stageId: deal['stageId'],
            contactId,
          })
        : null
      if (dealId)
        await dealEvent(c, body, {
          dealId,
          triggers: ['record_created'],
          stageId: typeof deal?.['stageId'] === 'string' ? deal['stageId'] : null,
        })
      const linked =
        kind === 'email'
          ? await unsorted.mail.assignSender(access.workspaceId, value, { contactId, dealId })
          : 0
      return c.json({ contactId, dealId, linkedLetters: linked, existing: existing !== null })
    })

    app.post('/workspaces/:workspaceId/unsorted/dismiss', async (c) => {
      const body = await jsonObject(c)
      const key = keyOf(body)
      const access = await gate(c, 'records.write')
      await unsorted.mail.dismiss(access.workspaceId, key, access.actorId, now().toISOString())
      const forgotten = key.startsWith('email:')
        ? await unsorted.mail.deleteUnsorted(access.workspaceId, key.slice('email:'.length))
        : 0
      return c.json({ dismissed: true, forgottenLetters: forgotten })
    })
  }

  /**
   * «Выгрузить»: the whole CRM table as CSV (Excel-friendly, with BOM) or XLSX, with linked names
   * and custom fields. Registered before `/:id` so `export` is never read as a record id.
   */
  for (const [collection, object] of [
    ['contacts', 'contact'],
    ['companies', 'company'],
    ['deals', 'deal'],
  ] as const) {
    app.get(`/workspaces/:workspaceId/records/${collection}/export`, async (c) => {
      const format = c.req.query('format') ?? 'csv'
      if (format !== 'csv' && format !== 'xlsx')
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
          format: 'UNSUPPORTED',
        })
      const access = await gate(c, 'records.read')
      if (!workspaceRoleHasPermission(access.role, 'exports.create'))
        throw new HttpError(
          403,
          'PERMISSION_DENIED',
          'errors.forbidden',
          undefined,
          'exports.create',
        )
      const result = await deps.records.run(
        access.workspaceId,
        { type: 'export', object },
        contextFor(c, access, { idempotent: false, body: null }),
      )
      const table = result.body as { columns: string[]; rows: string[][] }
      const file = encodeTable(format, table.columns, table.rows)
      const bytes =
        format === 'csv' ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), file.bytes]) : file.bytes
      const day = now().toISOString().slice(0, 10)
      return c.body(new Uint8Array(bytes), 200, {
        'content-type': file.contentType,
        'content-disposition': `attachment; filename="aera-${collection}-${day}.${file.extension}"`,
        'cache-control': 'no-store',
        'x-aera-rows': String(table.rows.length),
      })
    })
  }

  /**
   * «Импорт из файла» into the own CRM in one request: CSV (UTF-8 or Windows-1251, as amoCRM and
   * Битрикс24 export it) or XLSX, mapped column by column. `dryRun: true` shows what would happen
   * and changes nothing. Duplicates are skipped, so the same file can be uploaded again safely.
   */
  for (const [collection, object] of [
    ['contacts', 'contact'],
    ['companies', 'company'],
    ['deals', 'deal'],
  ] as const) {
    app.post(`/workspaces/:workspaceId/records/${collection}/import`, async (c) => {
      const body = await jsonObject(c)
      const dryRun = body.dryRun === true
      const access = await gate(c, 'records.write')
      if (!workspaceRoleHasPermission(access.role, 'imports.create'))
        throw new HttpError(
          403,
          'PERMISSION_DENIED',
          'errors.forbidden',
          undefined,
          'imports.create',
        )
      const file = importRows(object, body)
      const response = await run(
        c,
        'records.write',
        { type: 'import', object, rows: file.rows, dryRun },
        { idempotent: !dryRun, body },
      )
      if (!dryRun) return response
      // The preview also says which column went where, so the owner can correct the mapping.
      const preview = (await response.json()) as Record<string, unknown>
      return c.json({ ...preview, headers: file.headers, mapping: file.mapping }, 200)
    })
  }

  for (const [collection, object] of Object.entries(OBJECTS) as Array<
    [keyof typeof OBJECTS, NativeObject]
  >) {
    app.get(`/workspaces/:workspaceId/records/${collection}`, async (c) =>
      run(
        c,
        'records.read',
        { type: 'list', object, query: listQuery(c) },
        { idempotent: false, body: null },
      ),
    )
    app.post(`/workspaces/:workspaceId/records/${collection}`, async (c) => {
      const body = await jsonObject(c)
      const response = await run(
        c,
        'records.write',
        { type: 'create', object, body },
        { idempotent: true, body },
      )
      if (object === 'deal' && response.status === 201) {
        const created = (await response.clone().json()) as { id?: unknown; stageId?: unknown }
        if (typeof created.id === 'string')
          await dealEvent(c, body, {
            dealId: created.id,
            triggers: ['record_created'],
            stageId: typeof created.stageId === 'string' ? created.stageId : null,
          })
      }
      return response
    })
    app.get(`/workspaces/:workspaceId/records/${collection}/:id`, async (c) =>
      run(
        c,
        'records.read',
        { type: 'get', object, id: c.req.param('id') },
        { idempotent: false, body: null },
      ),
    )
    app.patch(`/workspaces/:workspaceId/records/${collection}/:id`, async (c) => {
      const body = await jsonObject(c)
      const id = c.req.param('id')
      const before = object === 'deal' ? await dealStage(c, id) : undefined
      const response = await run(
        c,
        'records.write',
        { type: 'update', object, id, body },
        { idempotent: false, body },
      )
      if (object === 'deal' && response.status === 200 && before !== undefined) {
        const updated = (await response.clone().json()) as { stageId?: unknown }
        const stageId = typeof updated.stageId === 'string' ? updated.stageId : null
        await dealEvent(c, body, {
          dealId: id,
          triggers: stageId !== before ? ['record_updated', 'stage_changed'] : ['record_updated'],
          stageId,
        })
      }
      return response
    })
    app.delete(`/workspaces/:workspaceId/records/${collection}/:id`, async (c) =>
      run(
        c,
        'records.delete',
        { type: 'delete', object, id: c.req.param('id') },
        { idempotent: true, body: null },
      ),
    )
    if (object !== 'property') {
      app.post(`/workspaces/:workspaceId/records/${collection}/:id/restore`, async (c) => {
        const body = await optionalBody(c)
        return run(
          c,
          'records.write',
          { type: 'restore', object, id: c.req.param('id') },
          { idempotent: true, body },
        )
      })
    }
  }

  for (const object of ['contact', 'company', 'deal'] as const) {
    const collection =
      object === 'contact' ? 'contacts' : object === 'company' ? 'companies' : 'deals'
    app.post(`/workspaces/:workspaceId/records/${collection}/bulk`, async (c) => {
      const body = await jsonObject(c)
      const action = nativeBulkAction(body)
      const response = await run(
        c,
        action === 'delete' ? 'records.delete' : 'records.write',
        { type: 'bulk', object, body },
        { idempotent: true, body },
      )
      // Deals moved to another stage start their workflows, as a single move does.
      if (object === 'deal' && action === 'update' && response.status === 200) {
        const result = (await response.clone().json()) as {
          updated?: Array<{ id?: unknown; stageId?: unknown; stageChanged?: unknown }>
        }
        for (const item of result.updated ?? []) {
          if (typeof item.id !== 'string') continue
          const stageId = typeof item.stageId === 'string' ? item.stageId : null
          await dealEvent(c, body, {
            dealId: item.id,
            triggers:
              item.stageChanged === true ? ['record_updated', 'stage_changed'] : ['record_updated'],
            stageId,
          })
        }
      }
      return response
    })
    app.post(`/workspaces/:workspaceId/records/${collection}/:id/merge`, async (c) => {
      const body = await jsonObject(c)
      return run(
        c,
        'records.delete',
        { type: 'merge', object, targetId: c.req.param('id'), body },
        { idempotent: true, body },
      )
    })
  }

  // Ask AERA → own CRM: a proposal first, the person's confirmation second (see ask-crm-actions).
  const askCrm = createAskCrmActions({
    records: deps.records,
    documents: (workspaceId) => deps.store.forWorkspace(workspaceId),
    now,
    newId: () => randomUUID(),
  })
  const askContext =
    (c: Context<Env>, access: Awaited<ReturnType<typeof gate>>): AskCrmContext =>
    (options) => ({
      ...contextFor(c, access, { idempotent: false, body: null }),
      ...options,
    })
  const askFailure = (error: unknown) => {
    if (error instanceof AskCrmActionError)
      return new HttpError(error.status, error.code, 'errors.validation')
    if (error instanceof NativeRecordFailure) return httpFailure(error)
    return error
  }
  const proposalDto = (proposal: AskCrmProposal) => ({
    id: proposal.id,
    type: proposal.type,
    status: proposal.status,
    summary: proposal.summary,
    expiresAt: proposal.expiresAt,
    failure: proposal.failure,
  })

  app.post('/workspaces/:workspaceId/ask-aera/crm-actions', async (c) => {
    const access = await gate(c, 'records.write')
    // With the Ask agent on, deal changes are proposed by POST /ask-aera as pending actions
    // (ADR-025 step 7): one path. Older proposals can still be confirmed or rejected below.
    if (process.env['AERA_ASK_AGENT'] === 'true')
      throw new HttpError(409, 'ASK_ACTIONS_ENABLED', 'errors.validation')
    const body = await jsonObject(c)
    const message = typeof body.message === 'string' ? body.message : ''
    const intent = parseAskCrmIntent(message)
    if (!intent) throw new HttpError(400, 'ACTION_NOT_UNDERSTOOD', 'errors.validation')
    try {
      const proposal = await askCrm.propose(
        access.workspaceId,
        access.actorId,
        intent,
        askContext(c, access),
      )
      return c.json(proposalDto(proposal), 201)
    } catch (error) {
      throw askFailure(error)
    }
  })

  app.post('/workspaces/:workspaceId/ask-aera/crm-actions/:proposalId/confirm', async (c) => {
    const access = await gate(c, 'records.write')
    try {
      const { proposal, result } = await askCrm.confirm(
        access.workspaceId,
        access.actorId,
        c.req.param('proposalId'),
        askContext(c, access),
      )
      if (
        result &&
        proposal.type !== 'create_deal' &&
        proposal.summary.dealId &&
        proposal.summary.toStage
      ) {
        const stageId = (result as { stageId?: unknown }).stageId
        if (typeof stageId === 'string')
          await dealEvent(c, null, {
            dealId: proposal.summary.dealId,
            triggers: ['stage_changed'],
            stageId,
            correlationId: proposal.id,
          })
      }
      return c.json({ ...proposalDto(proposal), record: result })
    } catch (error) {
      throw askFailure(error)
    }
  })

  app.post('/workspaces/:workspaceId/ask-aera/crm-actions/:proposalId/reject', async (c) => {
    const access = await gate(c, 'records.write')
    try {
      return c.json(
        proposalDto(
          await askCrm.reject(access.workspaceId, access.actorId, c.req.param('proposalId')),
        ),
      )
    } catch (error) {
      throw askFailure(error)
    }
  })

  /** «Воронка продаж» over AERA's own deals: reached stages, conversion, win rate, loss reasons. */
  app.get('/workspaces/:workspaceId/records/funnel', async (c) => {
    const bound = (name: 'from' | 'to') => {
      const raw = c.req.query(name)?.trim()
      if (!raw) return null
      const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw)
        ? new Date(`${raw}T00:00:00.000Z`)
        : new Date(raw)
      if (Number.isNaN(parsed.getTime()))
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [name]: 'INVALID' })
      return parsed.toISOString()
    }
    const text = (name: string, max: number) => {
      const raw = c.req.query(name)?.trim()
      return raw ? raw.slice(0, max) : null
    }
    return run(
      c,
      'records.read',
      {
        type: 'funnel',
        query: {
          pipelineId: text('pipelineId', 120),
          from: bound('from'),
          to: bound('to'),
          ownerId: text('ownerId', 120),
          source: text('source', 120),
        },
      },
      { idempotent: false, body: null },
    )
  })

  app.get('/workspaces/:workspaceId/records/duplicates', async (c) => {
    const object = c.req.query('object')
    if (object !== 'contact' && object !== 'company' && object !== 'deal') {
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { object: 'INVALID' })
    }
    return run(c, 'records.read', { type: 'duplicates', object }, { idempotent: false, body: null })
  })

  app.get('/workspaces/:workspaceId/records/associations', async (c) =>
    run(
      c,
      'records.read',
      { type: 'associate', op: 'list', query: listQuery(c) },
      { idempotent: false, body: null },
    ),
  )
  app.post('/workspaces/:workspaceId/records/associations', async (c) => {
    const body = await jsonObject(c)
    return run(
      c,
      'records.write',
      { type: 'associate', op: 'create', body },
      { idempotent: true, body },
    )
  })
  app.delete('/workspaces/:workspaceId/records/associations/:id', async (c) =>
    run(
      c,
      'records.delete',
      { type: 'associate', op: 'delete', id: c.req.param('id') },
      { idempotent: true, body: null },
    ),
  )

  app.post('/workspaces/:workspaceId/records/pipelines/:id/stages', async (c) => {
    const body = await jsonObject(c)
    return run(
      c,
      'records.write',
      { type: 'stage', op: 'create', pipelineId: c.req.param('id'), body },
      { idempotent: true, body },
    )
  })
  app.patch('/workspaces/:workspaceId/records/pipelines/:id/stages/:stageId', async (c) => {
    const body = await jsonObject(c)
    return run(
      c,
      'records.write',
      {
        type: 'stage',
        op: 'update',
        pipelineId: c.req.param('id'),
        id: c.req.param('stageId'),
        body,
      },
      { idempotent: false, body },
    )
  })
  app.delete('/workspaces/:workspaceId/records/pipelines/:id/stages/:stageId', async (c) =>
    run(
      c,
      'records.delete',
      { type: 'stage', op: 'delete', pipelineId: c.req.param('id'), id: c.req.param('stageId') },
      { idempotent: true, body: null },
    ),
  )

  app.get('/workspaces/:workspaceId/records/views', async (c) => {
    const object = viewObject(c.req.query('object'))
    return run(
      c,
      'records.read',
      { type: 'views', op: 'list', object },
      { idempotent: false, body: null },
    )
  })
  app.post('/workspaces/:workspaceId/records/views', async (c) => {
    const body = await jsonObject(c)
    return run(
      c,
      'records.write',
      { type: 'views', op: 'create', body },
      { idempotent: true, body },
    )
  })
  app.get('/workspaces/:workspaceId/records/views/:id', async (c) =>
    run(
      c,
      'records.read',
      { type: 'views', op: 'get', id: c.req.param('id') },
      { idempotent: false, body: null },
    ),
  )
  app.patch('/workspaces/:workspaceId/records/views/:id', async (c) => {
    const body = await jsonObject(c)
    return run(
      c,
      'records.write',
      { type: 'views', op: 'update', id: c.req.param('id'), body },
      { idempotent: false, body },
    )
  })
  app.delete('/workspaces/:workspaceId/records/views/:id', async (c) =>
    run(
      c,
      'records.delete',
      { type: 'views', op: 'delete', id: c.req.param('id') },
      { idempotent: true, body: null },
    ),
  )

  app.get('/workspaces/:workspaceId/records/audit', async (c) => {
    const object = viewObject(c.req.query('object'))
    const id = c.req.query('id') ?? ''
    if (!object)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { object: 'INVALID' })
    return run(
      c,
      'records.read',
      { type: 'audit', object, id, query: listQuery(c) },
      { idempotent: false, body: null },
    )
  })
}

function answer(c: Context<Env>, result: NativeRecordsResult) {
  if (result.status === 204) return c.body(null, 204)
  return c.json(result.body, result.status as 200)
}

function httpFailure(error: NativeRecordFailure): HttpError {
  if (error.kind === 'not_found') return new HttpError(404, 'RECORD_NOT_FOUND', 'records.notFound')
  if (error.kind === 'unconfirmed')
    return new HttpError(403, 'AI_CONFIRMATION_REQUIRED', 'records.aiConfirmation')
  if (error.kind === 'conflict' && error.code === 'VERSION_CONFLICT') {
    return new HttpError(409, 'VERSION_CONFLICT', 'records.versionConflict')
  }
  if (error.kind === 'conflict') return new HttpError(409, error.code, 'records.conflict')
  if (error.kind === 'limit')
    return new HttpError(409, error.code, 'errors.limitReached', error.fields)
  return new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', error.fields)
}

function originOf(c: Context<Env>, body: Record<string, unknown> | null): NativeOrigin {
  const raw = body?.origin ?? c.req.header('x-aera-record-origin') ?? 'user'
  return (NATIVE_ORIGINS as readonly string[]).includes(String(raw))
    ? (raw as NativeOrigin)
    : 'user'
}

function confirmed(c: Context<Env>, body: Record<string, unknown> | null) {
  return body?.confirmed === true || c.req.header('x-aera-record-confirmed') === 'true'
}

function correlation(body: Record<string, unknown> | null) {
  const value = body?.correlationId
  return typeof value === 'string' && value.length <= 80 ? value : null
}

function listQuery(c: Context<Env>): NativeListQuery {
  const limit = Number(c.req.query('limit') ?? '50')
  const archived = c.req.query('archived')
  return {
    limit: Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50,
    cursor: c.req.query('cursor') ?? null,
    sort: c.req.query('sort') ?? null,
    q: (c.req.query('q') ?? '').slice(0, 200),
    ownerId: c.req.query('ownerId') ?? null,
    pipelineId: c.req.query('pipelineId') ?? null,
    stageId: c.req.query('stageId') ?? null,
    companyId: c.req.query('companyId') ?? null,
    contactId: c.req.query('contactId') ?? null,
    tag: c.req.query('tag') ?? null,
    source: c.req.query('source') ?? null,
    archived: archived === 'true' ? true : archived === 'false' ? false : null,
    deleted: c.req.query('deleted') === 'true',
    viewId: c.req.query('viewId') ?? null,
  }
}

function viewObject(value: string | undefined): NativeObject | null {
  if (
    value === 'contact' ||
    value === 'company' ||
    value === 'deal' ||
    value === 'pipeline' ||
    value === 'property'
  ) {
    return value
  }
  return null
}

async function optionalBody(c: Context<Env>) {
  const text = await c.req.text()
  if (!text) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'INVALID_BODY', 'errors.invalidBody')
  }
  return parsed as Record<string, unknown>
}

export type { NativeRelated }

/** The file's rows mapped to import fields; a readable 400 for anything the importer cannot use. */
const IMPORT_HEADER_HINTS: Record<string, string[]> = {
  displayName: ['имя', 'фио', 'полное имя', 'контакт', 'name', 'full name'],
  email: ['email', 'e-mail', 'эл. почта', 'почта', 'рабочий email'],
  phone: ['телефон', 'рабочий телефон', 'мобильный телефон', 'phone', 'mobile'],
  company: ['компания', 'название компании', 'организация', 'company'],
  tags: ['теги', 'тег', 'tags'],
  name: ['название сделки', 'сделка', 'название', 'наименование', 'name', 'deal'],
  domain: ['сайт', 'домен', 'web', 'website', 'domain'],
  amount: ['бюджет', 'сумма', 'стоимость', 'amount', 'budget'],
  currency: ['валюта', 'currency'],
  pipeline: ['воронка', 'направление', 'pipeline'],
  stage: ['этап', 'этап сделки', 'статус', 'стадия', 'stage', 'status'],
  source: ['источник', 'источник сделки', 'utm_source', 'source'],
  contact: ['основной контакт', 'контакт', 'contact'],
  closeDate: ['дата закрытия', 'закрыта', 'close date'],
}

/** Column guesses by header name (amoCRM and Битрикс24 export headers in Russian). */
function guessMapping(object: 'contact' | 'company' | 'deal', headers: string[]) {
  const fields: string[] = [...NATIVE_IMPORT_FIELDS[object]]
  const hints = (field: string) =>
    object === 'company' && field === 'name'
      ? ['название', 'компания', 'наименование', 'name', 'company']
      : (IMPORT_HEADER_HINTS[field] ?? [])
  const taken = new Set<string>()
  const mapping: Record<string, string> = {}
  for (const exact of [true, false])
    for (const field of fields) {
      if (mapping[field]) continue
      const header = headers.find((candidate) => {
        if (taken.has(candidate)) return false
        const lower = candidate.trim().toLowerCase()
        return hints(field).some((hint) => (exact ? lower === hint : lower.includes(hint)))
      })
      if (header) {
        mapping[field] = header
        taken.add(header)
      }
    }
  return mapping
}

function importRows(
  object: 'contact' | 'company' | 'deal',
  body: Record<string, unknown>,
): { rows: Array<Record<string, string>>; headers: string[]; mapping: Record<string, string> } {
  const invalid = (field: string, code = 'INVALID') =>
    new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [field]: code })
  const format = body.format
  if (format !== 'csv' && format !== 'xlsx') throw invalid('format', 'UNSUPPORTED')
  let bytes: Buffer
  try {
    bytes = decodeImportBase64(body.contentBase64)
  } catch {
    throw invalid('contentBase64')
  }
  if (isLegacyXls(bytes)) throw invalid('format', 'XLS_UNSUPPORTED')
  let table
  try {
    table = format === 'xlsx' ? parseXlsx(bytes) : parseCsv(decodeText(bytes))
  } catch (error) {
    throw invalid('contentBase64', error instanceof Error ? error.message : 'FILE_UNREADABLE')
  }
  let mapping: Record<string, string> = {}
  const allowed = new Set<string>(NATIVE_IMPORT_FIELDS[object])
  if (
    body.mapping !== undefined &&
    body.mapping !== null &&
    (typeof body.mapping !== 'object' || Array.isArray(body.mapping))
  )
    throw invalid('mapping')
  for (const [field, header] of Object.entries((body.mapping ?? {}) as Record<string, unknown>)) {
    if (typeof header !== 'string' || !header.trim()) continue
    if (!allowed.has(field) && !/^prop:[a-z][a-z0-9_]{0,63}$/.test(field))
      throw invalid(`mapping.${field}`, 'UNKNOWN_FIELD')
    mapping[field] = header
  }
  if (Object.keys(mapping).length === 0) mapping = guessMapping(object, table.headers)
  const key = object === 'contact' ? null : 'name'
  if (key && !mapping[key]) throw invalid(`mapping.${key}`, 'REQUIRED')
  if (object === 'contact' && !mapping.displayName && !mapping.email && !mapping.phone)
    throw invalid('mapping.displayName', 'REQUIRED')
  for (const header of Object.values(mapping))
    if (!table.headers.includes(header)) throw invalid('mapping', 'HEADER_NOT_FOUND')
  const rows = mapRows(table, mapping)
  if (rows.length === 0) throw invalid('contentBase64', 'EMPTY')
  if (rows.length > NATIVE_IMPORT_ROW_LIMIT) throw invalid('contentBase64', 'TOO_MANY_ROWS')
  return { rows, headers: table.headers, mapping }
}

/** UTF-8 when the file is valid UTF-8, otherwise Windows-1251 (amoCRM and 1С exports). */
function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1251').decode(bytes)
  }
}
