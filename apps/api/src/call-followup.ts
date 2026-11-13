import { createHash } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { CrmStore, MaxStore } from '@aera/db'
import { loadSuppressionMatcher } from './signal-suppression'
import {
  CALL_FOLLOWUP_LIMITS,
  CALL_LOSS_LIMITS,
  estimateCallLoss,
  findCallsWithoutDeal,
  listAll,
  normalizePhone,
  workspaceRoleHasPermission,
  type CallDocument,
  type CallWithoutDeal,
  type CanonicalRecord,
  type Connection,
  type CrmObjectType,
  type FollowupCrmActivity,
  type FollowupCrmParty,
  type PotentialCallLoss,
  type Workspace,
  type WorkspaceRole,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace } from '@aera/semantic-layer'
import type { Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'
import type { ExtraAlert } from './telegram-notifications'
import { escapeHtml, windowFor, type Lang } from './telegram-text'
import {
  recordStaleDealReceipt,
  staleDealAlertKey,
  staleDealAlertText,
  staleDealDelivery,
} from './stale-deal-alerts'

const HOUR = 3_600_000
const MAX_NATIVE_PAGES = 50

export const callPhoneHash = (phoneKey: string): string =>
  createHash('sha256').update(phoneKey, 'utf8').digest('hex')

async function* nativeRecords(
  crm: CrmStore,
  workspaceId: string,
  type: CrmObjectType,
  scan: { complete: boolean } = { complete: true },
) {
  let cursor: string | undefined
  for (let page = 0; page < MAX_NATIVE_PAGES; page += 1) {
    const result = await crm.listRecords(workspaceId, type, {
      sort: 'createdAt',
      direction: 'desc',
      limit: 100,
      deleted: 'exclude',
      ...(cursor ? { cursor } : {}),
    })
    yield* result.items
    if (!result.nextCursor) return
    cursor = result.nextCursor
  }
  // Page cap reached: older contacts were not checked.
  scan.complete = false
}

const refKey = (connectionId: string, type: string, id: string) => `${connectionId}|${type}|${id}`

function phoneHash(record: CanonicalRecord): string | null {
  return record.crossReferences.find((xref) => xref.field === 'phone_hash')?.value ?? null
}

type SyncedLookup = {
  activities: FollowupCrmActivity[]
  parties: FollowupCrmParty[]
  /** Per connection: contacts/leads that carry a phone, i.e. what could be matched at all. */
  phoneRecords: Map<string, number>
}

function syncedActivities(records: readonly CanonicalRecord[]): SyncedLookup {
  const hashes = new Map<string, string>()
  const activities: FollowupCrmActivity[] = []
  const parties: FollowupCrmParty[] = []
  const phoneRecords = new Map<string, number>()

  for (const record of records) {
    if (record.deleted || (record.canonicalType !== 'customer' && record.canonicalType !== 'lead'))
      continue
    const hash = phoneHash(record)
    if (!hash) continue
    phoneRecords.set(record.connectionId, (phoneRecords.get(record.connectionId) ?? 0) + 1)
    parties.push({ phoneHash: hash })
    hashes.set(
      refKey(record.connectionId, record.source.providerEntityType, record.source.providerEntityId),
      hash,
    )
    if (record.canonicalType === 'lead') {
      activities.push({
        id: record.id,
        kind: 'lead',
        createdAt: record.occurredAt,
        phoneHash: hash,
      })
    }
  }

  for (const record of records) {
    if (record.deleted || !['opportunity', 'booking', 'order'].includes(record.canonicalType))
      continue
    const customer = record.relations.customer
    const lead = record.relations.lead
    const hash =
      (customer
        ? hashes.get(
            refKey(record.connectionId, customer.providerEntityType, customer.providerEntityId),
          )
        : undefined) ??
      (lead
        ? hashes.get(refKey(record.connectionId, lead.providerEntityType, lead.providerEntityId))
        : undefined)
    if (!hash) continue
    activities.push({
      id: record.id,
      kind: 'deal',
      createdAt: record.occurredAt,
      phoneHash: hash,
    })
  }

  return { activities, parties, phoneRecords }
}

type NativeLookup = {
  activities: FollowupCrmActivity[]
  parties: FollowupCrmParty[]
  contacts: number
  companies: number
  complete: boolean
}

async function nativeActivities(
  crm: CrmStore,
  workspaceId: string,
  wantedPhones: ReadonlySet<string>,
): Promise<NativeLookup> {
  const parties: Array<{ type: 'contact' | 'company'; id: string; phoneKey: string }> = []
  const scan = { complete: true }
  const checked = { contact: 0, company: 0 }
  for (const type of ['contact', 'company'] as const) {
    for await (const record of nativeRecords(crm, workspaceId, type, scan)) {
      if (record.objectType !== 'contact' && record.objectType !== 'company') continue
      checked[type] += 1
      const phoneKey = normalizePhone(record.phone)
      if (!phoneKey || !wantedPhones.has(phoneKey)) continue
      parties.push({ type, id: record.id, phoneKey })
    }
  }

  const activities = new Map<string, FollowupCrmActivity>()
  for (const party of parties) {
    const page = await crm.listRecords(workspaceId, 'deal', {
      associatedWith: { type: party.type, id: party.id },
      sort: 'createdAt',
      direction: 'desc',
      limit: 100,
      deleted: 'exclude',
    })
    for (const record of page.items) {
      if (record.objectType !== 'deal') continue
      activities.set(`${record.id}|${party.phoneKey}`, {
        id: record.id,
        kind: 'deal',
        createdAt: record.createdAt,
        phoneKey: party.phoneKey,
      })
    }
  }
  return {
    activities: [...activities.values()],
    parties: parties.map((party) => ({ phoneKey: party.phoneKey })),
    contacts: checked.contact,
    companies: checked.company,
    complete: scan.complete,
  }
}

/**
 * Which CRM sources the «звонок без сделки» check looked in. A source that could not be read
 * says why, so «сделки нет» is never claimed for a CRM AERA could not see.
 */
export type CallLookupSource = {
  connectionId: string
  displayName: string
  providerKey: string
  status: string
  /** Contacts/leads with a phone AERA could match against. */
  phoneRecords: number
  checked: boolean
  /**
   * `disconnected`: not read. `needs_permission`: the source asks to re-authorise or grant access.
   * `no_phone_data`: nothing to match (no phones synced, or no access to contacts).
   */
  issue: 'disconnected' | 'needs_permission' | 'no_phone_data' | null
}

export type CallLookupFootprint = {
  /** AERA's own CRM. `complete: false` = the contact scan hit its page cap. */
  aeraCrm: { contacts: number; companies: number; complete: boolean }
  sources: CallLookupSource[]
}

export type CallsWithoutDealScan = {
  items: CallWithoutDeal[]
  lookup: CallLookupFootprint
  calls: ReadonlyMap<string, CallDocument>
}

const PHONE_SOURCE_TYPES = new Set(['customer', 'lead', 'opportunity', 'booking', 'order'])

function lookupSources(
  connections: readonly Connection[],
  records: readonly CanonicalRecord[],
  phoneRecords: ReadonlyMap<string, number>,
): CallLookupSource[] {
  const relevant = new Set(
    records
      .filter((record) => !record.deleted && PHONE_SOURCE_TYPES.has(record.canonicalType))
      .map((record) => record.connectionId),
  )
  return connections
    .filter((connection) => connection.category === 'crm' || relevant.has(connection.id))
    .map((connection) => {
      const phones = phoneRecords.get(connection.id) ?? 0
      const status = connection.health.status
      const issue: CallLookupSource['issue'] =
        status === 'disconnected'
          ? 'disconnected'
          : status === 'action_required'
            ? 'needs_permission'
            : phones === 0
              ? 'no_phone_data'
              : null
      return {
        connectionId: connection.id,
        displayName: connection.displayName,
        providerKey: connection.providerKey,
        status,
        phoneRecords: phones,
        checked: status !== 'disconnected',
        issue,
      }
    })
    .sort(
      (a, b) =>
        a.displayName.localeCompare(b.displayName) || a.connectionId.localeCompare(b.connectionId),
    )
}

export async function loadCallsWithoutDeal(
  repo: WorkspaceRepository,
  crm: CrmStore,
  now: Date,
  hours = CALL_FOLLOWUP_LIMITS.defaultHours,
): Promise<CallWithoutDeal[]> {
  return (await scanCallsWithoutDeal(repo, crm, now, hours)).items
}

export async function scanCallsWithoutDeal(
  repo: WorkspaceRepository,
  crm: CrmStore,
  now: Date,
  hours = CALL_FOLLOWUP_LIMITS.defaultHours,
): Promise<CallsWithoutDealScan> {
  const from = new Date(
    now.getTime() - (hours + CALL_FOLLOWUP_LIMITS.lookbackHours) * HOUR,
  ).toISOString()
  const documents = await repo.runSales((writer) =>
    listAll(writer, {
      kind: 'call',
      status: null,
      ownerId: null,
      subjectType: null,
      subjectId: null,
      q: null,
      periodStart: from,
      periodEnd: null,
      cursor: null,
      limit: 50,
    }),
  )
  const callDocs = documents.filter((doc): doc is CallDocument => doc.kind === 'call')
  const calls = callDocs.map((doc) => ({
    id: doc.id,
    phoneKey: doc.phoneKey,
    direction: doc.direction,
    outcome: doc.outcome,
    occurredAt: doc.occurredAt,
    durationSeconds: doc.durationSeconds,
  }))
  const wanted = new Set(
    calls
      .filter((call) => call.direction === 'inbound' && call.phoneKey)
      .map((call) => call.phoneKey as string),
  )
  const byId = new Map(callDocs.map((doc) => [doc.id, doc]))
  const empty = (): CallsWithoutDealScan => ({
    items: [],
    lookup: { aeraCrm: { contacts: 0, companies: 0, complete: true }, sources: [] },
    calls: byId,
  })
  if (wanted.size === 0) return empty()

  const [native, records, connections] = await Promise.all([
    nativeActivities(crm, repo.workspaceId, wanted),
    repo.listRecords(),
    repo.listConnections(),
  ])
  const synced = syncedActivities(records)
  const items = findCallsWithoutDeal({
    calls,
    activities: [...native.activities, ...synced.activities],
    parties: [...native.parties, ...synced.parties],
    now,
    hours,
    phoneHash: callPhoneHash,
  })
  return {
    items,
    lookup: {
      aeraCrm: {
        contacts: native.contacts,
        companies: native.companies,
        complete: native.complete,
      },
      sources: lookupSources(connections, records, synced.phoneRecords),
    },
    calls: byId,
  }
}

/** One call behind an item, with its telephony reference when AERA has it. */
export type CallEvidence = {
  id: string
  occurredAt: string | null
  outcome: string | null
  durationSeconds: number | null
  /**
   * The telephony's own call id (MANGO `entry_id`) and connection. null for calls logged before
   * AERA kept the reference, or entered by hand. MANGO has no public per-call URL, so the stable
   * reference is this id, not a link.
   */
  provider: { connectionId: string; providerCallId: string } | null
}

export async function callEvidence(
  repo: WorkspaceRepository,
  docs: readonly CallDocument[],
): Promise<CallEvidence[]> {
  return repo.runSales(async (writer) =>
    Promise.all(
      docs.map(async (doc) => {
        let provider: CallEvidence['provider'] = null
        const hash =
          doc.subjectType === 'telephony_call' && doc.subjectId?.startsWith('mango:')
            ? doc.subjectId.slice('mango:'.length)
            : null
        if (hash && /^[a-f0-9]{40}$/.test(hash)) {
          const marker = await writer.get(`idem_mango_call_${hash}`)
          const body =
            marker?.kind === 'idempotency' &&
            marker.responseBody &&
            typeof marker.responseBody === 'object'
              ? (marker.responseBody as Record<string, unknown>)
              : null
          if (typeof body?.['entryId'] === 'string' && typeof body['connectionId'] === 'string')
            provider = { connectionId: body['connectionId'], providerCallId: body['entryId'] }
        }
        return {
          id: doc.id,
          occurredAt: doc.occurredAt,
          outcome: doc.outcome,
          durationSeconds: doc.durationSeconds,
          provider,
        }
      }),
    ),
  )
}

/**
 * Potential loss for the current list, from the workspace's own history: the same semantic layer
 * that feeds the dashboard supplies conversion and average paid check, so the numbers agree.
 */
export async function loadCallLoss(
  repo: WorkspaceRepository,
  items: readonly CallWithoutDeal[],
  now: Date,
): Promise<PotentialCallLoss> {
  const workspace = await repo.getWorkspace()
  const window = windowFor(now, CALL_LOSS_LIMITS.lookbackDays, workspace.entitlements.historyDays)
  const basis = { ...window.period, days: window.days }
  const analysis = await analyzeWorkspace(repo, {
    period: window.period,
    comparison: window.comparison,
    now,
  })
  const stage = (key: 'intents' | 'completed') =>
    analysis.current.funnel.find((item) => item.key === key)?.value ?? null
  return estimateCallLoss({
    items,
    conversion: analysis.current.metrics.lead_to_completed_rate,
    averagePaidCheck: analysis.current.metrics.avg_verified_revenue_per_completed,
    intents: stage('intents'),
    completed: stage('completed'),
    currency: workspace.baseCurrency,
    basis,
  })
}

/** «12 300 ₽» from minor units; other currencies keep their ISO code. */
export function formatLossAmount(valueMinor: number, currency: string, lang: Lang): string {
  const major = Math.round(valueMinor / 100)
  const grouped = new Intl.NumberFormat(lang === 'en' ? 'en-US' : 'ru-RU', {
    maximumFractionDigits: 0,
  })
    .format(major)
    .replace(/\u00a0|\u202f/g, ' ')
  return currency === 'RUB' ? `${grouped} ₽` : `${grouped} ${currency}`
}

function lossLine(loss: PotentialCallLoss | null, lang: Lang): string | null {
  if (!loss || loss.valueMinor === null || loss.conversion.rate === null) return null
  const amount = formatLossAmount(loss.valueMinor, loss.currency, lang)
  const check = formatLossAmount(loss.averagePaidCheckMinor ?? 0, loss.currency, lang)
  const rate = `${Math.round(loss.conversion.rate * 1000) / 10}%`
  return lang === 'en'
    ? `Potential loss (estimate): ${amount} = ${loss.qualifiedEnquiries} enquiries × ${rate} conversion × ${check} average paid check over ${loss.basis.days} days.`
    : `Потенциальная потеря (оценка): ${amount} = ${loss.qualifiedEnquiries} обращ. × конверсия ${rate} × средний оплаченный чек ${check} за ${loss.basis.days} дн.`
}

function alertText(
  workspaceName: string,
  items: readonly CallWithoutDeal[],
  hours: number,
  lang: Lang,
  html = false,
  loss: PotentialCallLoss | null = null,
) {
  const title = lang === 'en' ? 'Call without a CRM follow-up' : 'Звонок без продолжения в CRM'
  const rule =
    lang === 'en'
      ? `No lead or deal appeared within ${hours} h.`
      : `За ${hours} ч не появился лид или сделка.`
  const rows = items.map((item) => {
    const missed =
      item.missed > 0
        ? lang === 'en'
          ? `, missed: ${item.missed}`
          : `, пропущено: ${item.missed}`
        : ''
    return `• ${item.masked} — ${item.calls}${lang === 'en' ? ' call(s)' : ' звонк.'}${missed}`
  })
  const estimate = lossLine(loss, lang)
  return [
    title,
    html ? escapeHtml(workspaceName) : workspaceName,
    rule,
    '',
    ...rows,
    ...(estimate ? ['', html ? escapeHtml(estimate) : estimate] : []),
  ].join('\n')
}

/** Public, non-reversible handle of one number in the list (no phone digits leave Core). */
export const callItemKey = (phoneKey: string) => callPhoneHash(phoneKey).slice(0, 16)
const callAlertKey = (phoneKey: string) => `call:${callItemKey(phoneKey)}`

const MAX_TASK_BUTTONS = 5
/** Telegram callback payload prefix; the 16-hex item key keeps it far below Telegram's 64 bytes. */
export const CALL_TASK_CALLBACK = 'calltask:'

/** The same estimate restricted to the numbers one message lists, so text and amount agree. */
function lossFor(loss: PotentialCallLoss, items: readonly CallWithoutDeal[]) {
  const qualifiedEnquiries = items.filter((item) => item.qualified).length
  if (loss.valueMinor === null || loss.conversion.rate === null || !loss.averagePaidCheckMinor)
    return { qualifiedEnquiries }
  if (qualifiedEnquiries === 0) return { qualifiedEnquiries, valueMinor: null }
  return {
    qualifiedEnquiries,
    valueMinor: Math.round(qualifiedEnquiries * loss.conversion.rate * loss.averagePaidCheckMinor),
  }
}

const TASK_TEXT = {
  ru: {
    button: 'Задача',
    title: (phone: string) => `Перезвонить: ${phone}`,
    body: (item: CallWithoutDeal, hours: number) =>
      [
        `Входящий звонок без лида и сделки в CRM дольше ${hours} ч.`,
        `Звонков: ${item.calls}${item.missed ? `, пропущено: ${item.missed}` : ''}.`,
        `Первый: ${item.firstAt}, последний: ${item.lastAt} (UTC).`,
        'Перезвоните и заведите лид или сделку в CRM.',
      ].join('\n'),
    created: 'Задача создана',
    existing: 'Задача уже создана',
    gone: 'Этого звонка больше нет в списке: лид или сделка уже появились.',
    denied: 'Нет прав на создание задач в этом пространстве.',
  },
  en: {
    button: 'Task',
    title: (phone: string) => `Call back: ${phone}`,
    body: (item: CallWithoutDeal, hours: number) =>
      [
        `Inbound call without a CRM lead or deal for more than ${hours} h.`,
        `Calls: ${item.calls}${item.missed ? `, missed: ${item.missed}` : ''}.`,
        `First: ${item.firstAt}, last: ${item.lastAt} (UTC).`,
        'Call back and create a lead or deal in the CRM.',
      ].join('\n'),
    created: 'Task created',
    existing: 'Task already exists',
    gone: 'This call is no longer in the list: a lead or deal already exists.',
    denied: 'You cannot create tasks in this workspace.',
  },
} as const

/** Full number for the assignee who has to call back; tasks are visible to workspace members only. */
function displayPhone(phoneKey: string): string {
  if (phoneKey.length === 11 && phoneKey.startsWith('7'))
    return `+7 ${phoneKey.slice(1, 4)} ${phoneKey.slice(4, 7)}-${phoneKey.slice(7, 9)}-${phoneKey.slice(9)}`
  return `+${phoneKey}`
}

export type CallTaskOutcome =
  | { status: 'created' | 'existing'; taskId: string; ownerId: string; dueAt: string | null }
  | { status: 'not_found' }
  | { status: 'forbidden' }

/**
 * Creates one AERA call-back task for a number from «звонок без лида/сделки». The person asking
 * confirms it (button or explicit API call); nothing is written to an external CRM here.
 * Default assignee: the telephony owner when the actor may assign, otherwise the actor.
 * One task per number and episode (first unanswered call), so repeated taps are no-ops.
 */
export async function createCallFollowupTask(input: {
  repo: WorkspaceRepository
  crm: CrmStore
  actorId: string
  role: WorkspaceRole
  key: string
  ownerId?: string | null
  isActiveMember: (userId: string) => Promise<boolean>
  lang: Lang
  now: Date
}): Promise<CallTaskOutcome> {
  if (
    !workspaceRoleHasPermission(input.role, 'sales.read') ||
    !workspaceRoleHasPermission(input.role, 'tasks.write')
  )
    return { status: 'forbidden' }
  const items = await loadCallsWithoutDeal(input.repo, input.crm, input.now)
  const item = items.find((candidate) => callItemKey(candidate.phoneKey) === input.key)
  if (!item) return { status: 'not_found' }

  const canAssign = workspaceRoleHasPermission(input.role, 'tasks.assign')
  let ownerId = input.actorId
  if (input.ownerId) {
    if (input.ownerId !== input.actorId && !canAssign) return { status: 'forbidden' }
    if (!(await input.isActiveMember(input.ownerId))) return { status: 'forbidden' }
    ownerId = input.ownerId
  } else if (canAssign) {
    const telephony = await input.repo.runSales((writer) => writer.get('telephony'))
    const candidate =
      telephony?.kind === 'telephony_config' && telephony.ownerId ? telephony.ownerId : null
    if (candidate && (await input.isActiveMember(candidate))) ownerId = candidate
  }

  const idempotencyKey = `calltask:${input.key}:${item.firstAt}`
  const existing = await input.repo
    .work()
    .read(
      (engine) => engine.snapshot().idempotency.find((row) => row.key === idempotencyKey) ?? null,
    )
  const t = TASK_TEXT[input.lang]
  const result = await input.repo
    .work()
    .commit({ key: idempotencyKey, hash: idempotencyKey }, (engine) => ({
      status: 201,
      body: engine.createTask(
        {
          title: t.title(displayPhone(item.phoneKey)),
          body: t.body(item, CALL_FOLLOWUP_LIMITS.defaultHours),
          type: 'call',
          ownerId,
          origin: 'user',
          dueAt: new Date(input.now.getTime() + HOUR).toISOString(),
        },
        input.actorId,
      ),
    }))
  const task = (
    result.body as { task: { id: string; ownerId: string | null; dueAt: string | null } }
  ).task
  return {
    status: existing ? 'existing' : 'created',
    taskId: task.id,
    ownerId: task.ownerId ?? ownerId,
    dueAt: task.dueAt,
  }
}

/** Telegram reply for a tapped «Задача» button. */
export function callTaskReply(outcome: CallTaskOutcome, lang: Lang): string {
  const t = TASK_TEXT[lang]
  if (outcome.status === 'created') return t.created
  if (outcome.status === 'existing') return t.existing
  if (outcome.status === 'not_found') return t.gone
  return t.denied
}

/** Telegram «Задача» button: same rules as the cabinet button, default assignee. */
export function telegramCallTask(
  store: TenantStore,
  crm: CrmStore,
  now: () => Date = () => new Date(),
) {
  return async (input: {
    repo: WorkspaceRepository
    actorId: string
    role: WorkspaceRole
    key: string
    lang: Lang
  }): Promise<string> => {
    const outcome = await createCallFollowupTask({
      ...input,
      crm,
      isActiveMember: async (userId) =>
        (await store.listMemberships(userId)).some(
          (item) => item.workspaceId === input.repo.workspaceId && item.status === 'active',
        ),
      now: now(),
    })
    return callTaskReply(outcome, input.lang)
  }
}

/** Telegram plugs this into its existing alert scheduler so all alert keys share one fingerprint. */
export function callFollowupTelegramAlerts(crm: CrmStore, now: () => Date = () => new Date()) {
  return async (input: {
    repo: WorkspaceRepository
    workspace: Workspace
    role: WorkspaceRole
    lang: Lang
    at: Date
  }): Promise<ReadonlyArray<ExtraAlert>> => {
    if (!workspaceRoleHasPermission(input.role, 'sales.read')) return []
    const at = now()
    const suppression = await loadSuppressionMatcher(input.repo, at)
    const items = (await loadCallsWithoutDeal(input.repo, crm, at)).filter(
      (item) => !suppression.isKeySuppressed(callAlertKey(item.phoneKey)),
    )
    if (items.length === 0) return []
    const loss = await loadCallLoss(input.repo, items, at).catch(() => null)
    const keyed = items.map((item) => ({ key: callAlertKey(item.phoneKey), item }))
    const canTask = workspaceRoleHasPermission(input.role, 'tasks.write')
    const fresh = (keys: ReadonlySet<string>) =>
      keyed.filter(({ key }) => keys.has(key)).map(({ item }) => item)
    return [
      {
        keys: keyed.map(({ key }) => key),
        compose: (keys) =>
          alertText(
            input.workspace.name,
            fresh(keys),
            CALL_FOLLOWUP_LIMITS.defaultHours,
            input.lang,
            true,
            loss ? { ...loss, ...lossFor(loss, fresh(keys)) } : null,
          ),
        ...(canTask
          ? {
              actions: (keys: ReadonlySet<string>) =>
                fresh(keys)
                  .slice(0, MAX_TASK_BUTTONS)
                  .map((item) => ({
                    text: `${TASK_TEXT[input.lang].button}: ${item.masked}`,
                    callback_data: `${CALL_TASK_CALLBACK}${callItemKey(item.phoneKey)}`,
                  })),
            }
          : {}),
      },
    ]
  }
}

export function registerCallFollowupRoutes(
  app: Hono<Env>,
  deps: { auth: AuthService; store: TenantStore; crm: CrmStore; now?: () => Date },
) {
  const now = deps.now ?? (() => new Date())
  app.get('/workspaces/:workspaceId/calls-without-deal', async (c) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId && item.status === 'active',
    )
    if (!membership) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, 'sales.read'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: 'sales.read' })
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    const at = now()
    const scan = await scanCallsWithoutDeal(repo, deps.crm, at)
    const potentialLoss = await loadCallLoss(repo, scan.items, at)
    const items = await Promise.all(
      scan.items.map(async ({ phoneKey, callIds, ...item }) => ({
        ...item,
        key: callItemKey(phoneKey),
        calls: await callEvidence(
          repo,
          callIds.flatMap((id) => scan.calls.get(id) ?? []),
        ),
      })),
    )
    return c.json({
      hours: CALL_FOLLOWUP_LIMITS.defaultHours,
      items,
      lookup: scan.lookup,
      potentialLoss,
      canCreateTask: workspaceRoleHasPermission(membership.role, 'tasks.write'),
    })
  })

  app.post('/workspaces/:workspaceId/calls-without-deal/:key/task', async (c) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const key = c.req.param('key')
    const memberships = await deps.store.listMemberships(userId)
    const membership = memberships.find(
      (item) => item.workspaceId === workspaceId && item.status === 'active',
    )
    if (!membership) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!/^[a-f0-9]{16}$/.test(key)) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || body['confirm'] !== true)
      throw new HttpError(400, 'CONFIRMATION_REQUIRED', 'errors.validation', {
        confirm: 'REQUIRED',
      })
    const requestedOwner = body['ownerId']
    if (
      requestedOwner !== undefined &&
      requestedOwner !== null &&
      typeof requestedOwner !== 'string'
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { ownerId: 'INVALID' })
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    const outcome = await createCallFollowupTask({
      repo,
      crm: deps.crm,
      actorId: userId,
      role: membership.role,
      key,
      ownerId: typeof requestedOwner === 'string' && requestedOwner ? requestedOwner : null,
      isActiveMember: async (candidate) =>
        (await deps.store.listMemberships(candidate)).some(
          (item) => item.workspaceId === workspaceId && item.status === 'active',
        ),
      lang: body['lang'] === 'en' ? 'en' : 'ru',
      now: now(),
    })
    if (outcome.status === 'forbidden')
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: 'tasks.write' })
    if (outcome.status === 'not_found') throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return c.json(outcome, outcome.status === 'created' ? 201 : 200)
  })
}

export type MaxCallFollowupSchedulerOptions = {
  tenantStore: TenantStore
  crm: CrmStore
  maxStore: MaxStore
  send: (
    chatId: string,
    text: string,
  ) => Promise<{
    kind: 'accepted' | 'retryable' | 'rejected' | 'unknown'
  }>
  isFrozen?: (workspaceId: string) => Promise<boolean>
  now?: () => Date
  intervalMs?: number
}

/** MAX equivalent until TZ 12 folds every notification into the common delivery abstraction. */
export function startMaxCallFollowupScheduler(
  options: MaxCallFollowupSchedulerOptions,
): () => void {
  const now = options.now ?? (() => new Date())
  let running = false
  const sweep = async () => {
    if (running) return
    running = true
    try {
      const at = now()
      for (const account of await options.maxStore.listAccounts()) {
        if (account.stoppedAt || !account.notificationsEnabled || !account.criticalAlertsEnabled)
          continue
        try {
          if (await options.isFrozen?.(account.workspaceId)) continue
          const membership = (await options.tenantStore.listMemberships(account.userId)).find(
            (item) => item.workspaceId === account.workspaceId && item.status === 'active',
          )
          if (!membership || !workspaceRoleHasPermission(membership.role, 'sales.read')) continue
          const repo = await options.tenantStore.forWorkspace(account.workspaceId)
          const workspace = await repo.getWorkspace()
          if ((workspace.status ?? 'active') !== 'active') continue
          const suppression = await loadSuppressionMatcher(repo, at)
          const items = (await loadCallsWithoutDeal(repo, options.crm, at)).filter(
            (item) => !suppression.isKeySuppressed(callAlertKey(item.phoneKey)),
          )
          const current = items.map((item) => callAlertKey(item.phoneKey))
          const known = new Set(account.lastAlertFingerprint?.split('|').filter(Boolean) ?? [])
          const freshKeys = new Set(current.filter((key) => !known.has(key)))
          const freshItems = items.filter((item) => freshKeys.has(callAlertKey(item.phoneKey)))
          let callsDelivered = true
          if (freshItems.length > 0) {
            const loss = await loadCallLoss(repo, items, at).catch(() => null)
            const result = await options.send(
              account.chatId,
              alertText(
                workspace.name,
                freshItems,
                CALL_FOLLOWUP_LIMITS.defaultHours,
                account.language,
                false,
                loss ? { ...loss, ...lossFor(loss, freshItems) } : null,
              ),
            )
            callsDelivered = result.kind === 'accepted'
          }
          // Stale deals (R04) share this sweep so both write one fingerprint without racing.
          const stale = await staleDealDelivery({
            repo,
            workspace,
            userId: account.userId,
            role: membership.role,
            at,
          })
          const knownStale = [...known].filter((key) => key.startsWith('stale:'))
          const freshStale = stale.deals.filter((deal) => !known.has(staleDealAlertKey(deal)))
          let staleKeys = stale.keys.filter((key) => known.has(key))
          if (freshStale.length > 0 && !stale.hold) {
            const result = await options.send(
              account.chatId,
              staleDealAlertText(workspace.name, freshStale, account.language, false),
            )
            if (result.kind === 'accepted') {
              staleKeys = stale.keys
              await recordStaleDealReceipt(repo, {
                userId: account.userId,
                channel: 'max',
                count: freshStale.length,
                at,
              }).catch(() => undefined)
            } else staleKeys = knownStale
          }
          const otherKeys = [...known].filter(
            (key) => !key.startsWith('call:') && !key.startsWith('stale:'),
          )
          const callKeys = callsDelivered
            ? current
            : [...known].filter((key) => key.startsWith('call:'))
          await options.maxStore.updateDeliveryState(
            account.maxUserId,
            {
              lastAlertFingerprint:
                [...new Set([...otherKeys, ...callKeys, ...staleKeys])].sort().join('|') || null,
            },
            at.toISOString(),
          )
        } catch (error) {
          console.error(
            '[max] call follow-up account failed:',
            error instanceof Error ? error.message : 'unknown',
          )
        }
      }
    } catch (error) {
      console.error(
        '[max] call follow-up sweep failed:',
        error instanceof Error ? error.message : 'unknown',
      )
    } finally {
      running = false
    }
  }

  const timer = setInterval(() => void sweep(), options.intervalMs ?? 5 * 60_000)
  timer.unref()
  const initial = setTimeout(() => void sweep(), 20_000)
  initial.unref()
  return () => {
    clearInterval(timer)
    clearTimeout(initial)
  }
}
