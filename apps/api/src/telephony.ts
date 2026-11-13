import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { TelephonyExtensionStore } from '@aera/db'
import {
  crmDisplayName,
  workspaceRoleHasPermission,
  type CrmRecord,
  type WorkspacePermission,
} from '@aera/domain'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import type { Context, Hono } from 'hono'
import type { CrmService } from './crm-service'
import { bearer, HttpError, jsonObject, type Env } from './http'
import {
  listMangoUsers,
  MANGO_OFFICE_PROVIDER_KEY,
  MangoOfficeError,
  mangoCredentials,
  startMangoCallback,
  type MangoCallState,
  type MangoOfficeCredentials,
  type MangoUser,
} from './mango-office'
import { RateLimiter } from './rate-limit'
import {
  startZadarmaCallback,
  ZADARMA_PROVIDER_KEY,
  ZadarmaError,
  zadarmaCredentials,
  type ZadarmaCredentials,
} from './zadarma'
import type { ProfileDirectory, TeamTenantStore } from './team'

/**
 * Telephony for managers (amoCRM/Pipedrive-style): click-to-call from a contact or deal through
 * the workspace's MANGO OFFICE or Zadarma, and a pop-up with the client card while a call rings.
 */

const LIVE_TTL_MS = 2 * 60 * 60 * 1000

export type LiveCall = MangoCallState & { workspaceId: string; updatedAt: number }

/** Calls in progress per workspace, fed by MANGO `call` notifications. Short-lived by design. */
export class LiveCallRegistry {
  private readonly calls = new Map<string, Map<string, LiveCall>>()

  constructor(
    private readonly clock: () => number = Date.now,
    /** Told after each accepted change, e.g. to push a live update to the cabinet. */
    private readonly onChange?: (workspaceId: string) => void,
  ) {}

  record(workspaceId: string, event: MangoCallState): void {
    const now = this.clock()
    const calls = this.calls.get(workspaceId) ?? new Map<string, LiveCall>()
    for (const [id, call] of calls) if (now - call.updatedAt > LIVE_TTL_MS) calls.delete(id)
    const previous = calls.get(event.callId)
    // MANGO may deliver out of order; `seq` grows within one call.
    if (previous && event.seq && previous.seq > event.seq) return
    if (previous?.state === 'ended') return
    // Ended calls stay as tombstones until the TTL so a late «Connected» cannot revive them.
    calls.set(event.callId, { ...event, workspaceId, updatedAt: now })
    this.calls.set(workspaceId, calls)
    this.onChange?.(workspaceId)
  }

  forExtension(workspaceId: string, extension: string): LiveCall[] {
    const now = this.clock()
    return [...(this.calls.get(workspaceId)?.values() ?? [])]
      .filter(
        (call) =>
          call.state !== 'ended' &&
          call.extension === extension &&
          now - call.updatedAt <= LIVE_TTL_MS,
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }
}

export type TelephonyDeps = {
  auth: AuthService
  store: TeamTenantStore
  profiles: ProfileDirectory
  runtime: Pick<IntegrationRuntime, 'store' | 'vault'>
  extensions: TelephonyExtensionStore
  live: LiveCallRegistry
  crm?: CrmService
  fetcher?: typeof fetch
  now?: () => Date
}

const digits = (value: string | null | undefined) => (value ?? '').replace(/\D/g, '')

/** Russian-style numbers to E.164 digits (8XXXXXXXXXX → 7XXXXXXXXXX, 10 digits → 7…). */
export function dialableNumber(value: string): string | null {
  let number = digits(value)
  if (number.length === 11 && number.startsWith('8')) number = `7${number.slice(1)}`
  if (number.length === 10 && number.startsWith('9')) number = `7${number}`
  return number.length >= 10 && number.length <= 15 ? number : null
}

const samePhone = (a: string | null | undefined, b: string | null | undefined) => {
  const x = digits(a).slice(-10)
  const y = digits(b).slice(-10)
  return x.length >= 7 && x === y
}

const EXTENSION = /^\d{1,10}$/

export function registerTelephonyRoutes(app: Hono<Env>, deps: TelephonyDeps) {
  const now = deps.now ?? (() => new Date())
  const fetcher = deps.fetcher ?? fetch
  const callLimiter = new RateLimiter(now, 20, 60_000)
  const usersCache = new Map<string, { at: number; users: MangoUser[] }>()

  const access = async (c: Context<Env>, permission: WorkspacePermission) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId') ?? ''
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: permission })
    return {
      workspaceId,
      userId,
      manager: workspaceRoleHasPermission(membership.role, 'sales.manage'),
    }
  }

  /** The workspace's live MANGO connection and its credentials, or null when none is connected. */
  const mango = async (workspaceId: string): Promise<MangoOfficeCredentials | null> => {
    const repo = await deps.runtime.store.forWorkspace(workspaceId)
    const connection = (await repo.listConnections()).find(
      (item) =>
        item.providerKey === MANGO_OFFICE_PROVIDER_KEY && item.health.status !== 'disconnected',
    )
    if (!connection) return null
    try {
      return mangoCredentials(
        await deps.runtime.vault.get(repo, { workspaceId, connectionId: connection.id }),
      )
    } catch {
      return null
    }
  }

  /** Zadarma, the second PBX, when MANGO is not connected. */
  const zadarma = async (workspaceId: string): Promise<ZadarmaCredentials | null> => {
    const repo = await deps.runtime.store.forWorkspace(workspaceId)
    const connection = (await repo.listConnections()).find(
      (item) => item.providerKey === ZADARMA_PROVIDER_KEY && item.health.status !== 'disconnected',
    )
    if (!connection) return null
    try {
      return zadarmaCredentials(
        await deps.runtime.vault.get(repo, { workspaceId, connectionId: connection.id }),
      )
    } catch {
      return null
    }
  }

  type Pbx =
    | { kind: 'mango'; credentials: MangoOfficeCredentials }
    | { kind: 'zadarma'; credentials: ZadarmaCredentials }

  /** The workspace's PBX: MANGO OFFICE first, then Zadarma. */
  const pbx = async (workspaceId: string): Promise<Pbx | null> => {
    const fromMango = await mango(workspaceId)
    if (fromMango) return { kind: 'mango', credentials: fromMango }
    const fromZadarma = await zadarma(workspaceId)
    return fromZadarma ? { kind: 'zadarma', credentials: fromZadarma } : null
  }

  const mangoUsers = async (workspaceId: string, credentials: MangoOfficeCredentials) => {
    const cached = usersCache.get(workspaceId)
    if (cached && Date.now() - cached.at < 10 * 60_000) return cached.users
    const users = await listMangoUsers(credentials, fetcher)
    usersCache.set(workspaceId, { at: Date.now(), users })
    return users
  }

  /** Saved extension first; otherwise the PBX employee with the same e-mail as the AERA user. */
  const extensionOf = async (
    workspaceId: string,
    userId: string,
    line: Pbx,
  ): Promise<string | null> => {
    const saved = (await deps.extensions.list(workspaceId)).find((item) => item.userId === userId)
    if (saved) return saved.extension
    // Zadarma's API has no employee e-mails, so its extensions are set by hand.
    if (line.kind !== 'mango') return null
    const credentials = line.credentials
    const email = (await deps.profiles.getUser(userId))?.email.toLowerCase()
    if (!email) return null
    try {
      return (
        (await mangoUsers(workspaceId, credentials)).find((u) => u.email === email)?.extension ??
        null
      )
    } catch {
      return null
    }
  }

  const contactByPhone = async (workspaceId: string, phone: string | null) => {
    if (!deps.crm || !phone || digits(phone).length < 7) return null
    const { items } = await deps.crm.store.listRecords(workspaceId, 'contact', {
      q: digits(phone).slice(-4),
      sort: 'updatedAt',
      direction: 'desc',
      limit: 100,
    })
    return (
      items.find(
        (record: CrmRecord) => record.objectType === 'contact' && samePhone(record.phone, phone),
      ) ?? null
    )
  }

  const openDealFor = async (workspaceId: string, contactId: string) => {
    if (!deps.crm) return null
    const pipelines = await deps.crm.listPipelines(workspaceId)
    const open = new Set(
      pipelines.flatMap((p) => p.stages.filter((s) => s.kind === 'open').map((s) => s.id)),
    )
    const { items } = await deps.crm.store.listRecords(workspaceId, 'deal', {
      associatedWith: { type: 'contact', id: contactId },
      sort: 'updatedAt',
      direction: 'desc',
      limit: 20,
    })
    return (
      items.find((record: CrmRecord) => record.objectType === 'deal' && open.has(record.stageId)) ??
      null
    )
  }

  const base = '/workspaces/:workspaceId/telephony'

  /** What the cabinet needs to show a «Позвонить» button. */
  app.get(`${base}/me`, async (c) => {
    const { workspaceId, userId } = await access(c, 'crm.read')
    const line = await pbx(workspaceId)
    if (!line) return c.json({ connected: false, extension: null })
    return c.json({
      connected: true,
      provider: line.kind,
      extension: await extensionOf(workspaceId, userId, line),
    })
  })

  app.get(`${base}/extensions`, async (c) => {
    const { workspaceId, userId, manager } = await access(c, 'crm.read')
    const line = await pbx(workspaceId)
    if (!line) return c.json({ connected: false, employees: [], members: [] })
    let employees: MangoUser[] = []
    let employeesError: string | null = null
    if (line.kind === 'mango')
      try {
        employees = await mangoUsers(workspaceId, line.credentials)
      } catch (error) {
        employeesError = error instanceof MangoOfficeError ? error.code : 'MANGO_USERS_FAILED'
      }
    const saved = new Map(
      (await deps.extensions.list(workspaceId)).map((item) => [item.userId, item.extension]),
    )
    const repo = await deps.store.forWorkspace(workspaceId)
    const memberships = (await repo.listTeamMemberships()).filter(
      (item) => item.status === 'active' && (manager || item.userId === userId),
    )
    const members = (
      await Promise.all(
        memberships.map(async (item) => {
          const user = await deps.profiles.getUser(item.userId)
          if (!user) return null
          const auto = employees.find((u) => u.email === user.email.toLowerCase())?.extension
          return {
            userId: item.userId,
            displayName: user.displayName,
            extension: saved.get(item.userId) ?? auto ?? null,
            source: saved.has(item.userId) ? 'manual' : auto ? 'email' : null,
          }
        }),
      )
    ).filter((item): item is NonNullable<typeof item> => item !== null)
    return c.json({
      connected: true,
      provider: line.kind,
      employees: manager ? employees.map((u) => ({ name: u.name, extension: u.extension })) : [],
      employeesError,
      members,
    })
  })

  app.put(`${base}/extensions/:userId`, async (c) => {
    const { workspaceId } = await access(c, 'sales.manage')
    const target = c.req.param('userId') ?? ''
    const repo = await deps.store.forWorkspace(workspaceId)
    const member = (await repo.listTeamMemberships()).find(
      (item) => item.userId === target && item.status === 'active',
    )
    if (!member) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'errors.notFound')
    const body = await jsonObject(c)
    const raw = body['extension']
    const extension = raw === null || raw === '' ? null : typeof raw === 'string' ? raw.trim() : ''
    if (extension !== null && !EXTENSION.test(extension))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { extension: 'INVALID' })
    await deps.extensions.set(workspaceId, target, extension, now().toISOString())
    return c.json({ ok: true, userId: target, extension })
  })

  /** Click-to-call: the manager's phone rings first, then MANGO dials the client. */
  app.post(`${base}/call`, async (c) => {
    const { workspaceId, userId } = await access(c, 'crm.write')
    if (!callLimiter.allow(`${workspaceId}:${userId}`))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    const toNumber = typeof body['to'] === 'string' ? dialableNumber(body['to']) : null
    if (!toNumber)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { to: 'INVALID' })
    const line = await pbx(workspaceId)
    if (!line) throw new HttpError(409, 'TELEPHONY_NOT_CONNECTED', 'errors.conflict')
    const extension = await extensionOf(workspaceId, userId, line)
    if (!extension) throw new HttpError(409, 'TELEPHONY_EXTENSION_REQUIRED', 'errors.conflict')
    const commandId = `aera_${randomUUID()}`
    if (line.kind === 'zadarma') {
      try {
        await startZadarmaCallback(line.credentials, { extension, toNumber }, fetcher)
      } catch (error) {
        const code = error instanceof ZadarmaError ? error.code : 'ZADARMA_CALL_FAILED'
        throw new HttpError(502, code, 'errors.serviceUnavailable')
      }
      return c.json({ ok: true, commandId, extension }, 202)
    }
    try {
      await startMangoCallback(line.credentials, { commandId, extension, toNumber }, fetcher)
    } catch (error) {
      const code = error instanceof MangoOfficeError ? error.code : 'MANGO_CALL_FAILED'
      throw new HttpError(
        502,
        code.startsWith('MANGO_') ? code : 'MANGO_CALL_FAILED',
        'errors.serviceUnavailable',
      )
    }
    return c.json({ ok: true, commandId, extension }, 202)
  })

  /** Calls on the current user's extension right now, with the matching client and open deal. */
  app.get(`${base}/live`, async (c) => {
    const { workspaceId, userId } = await access(c, 'crm.read')
    const line = await pbx(workspaceId)
    if (!line) return c.json({ calls: [] })
    const extension = await extensionOf(workspaceId, userId, line)
    if (!extension) return c.json({ calls: [] })
    const calls = await Promise.all(
      deps.live
        .forExtension(workspaceId, extension)
        .slice(0, 3)
        .map(async (call) => {
          const contact = await contactByPhone(workspaceId, call.externalNumber)
          const deal = contact ? await openDealFor(workspaceId, contact.id) : null
          return {
            id: call.callId,
            direction: call.direction,
            state: call.state,
            number: call.externalNumber,
            since: call.at,
            contact: contact ? { id: contact.id, name: crmDisplayName(contact) } : null,
            deal: deal ? { id: deal.id, name: crmDisplayName(deal) } : null,
          }
        }),
    )
    return c.json({ calls })
  })
}
