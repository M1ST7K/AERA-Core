import type { AuthService } from '@aera/auth'
import type { AccessPolicyStore, CrmStore } from '@aera/db'
import {
  CALL_FOLLOWUP_LIMITS,
  clampHours,
  findCallsWithoutDeal,
  listAll,
  normalizePhone,
  recordListFilter,
  workspaceRoleHasPermission,
  type CallDocument,
  type CallWithoutDeal,
  type CanonicalRecord,
  type CrmObjectType,
  type CrmRecord,
  type FollowupDeal,
  type FollowupParty,
  type ProviderRef,
  type Workspace,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'
import { loadAccessActor } from './record-access'
import { alertKeyHash, type ExtraAlert } from './telegram-notifications'
import { composeCallsWithoutDealAlert, type Lang } from './telegram-text'

/**
 * «Звонок есть, сделки нет» (ТЗ 6): incoming telephony calls whose number did not become either
 * a CRM lead or a deal within the workspace's configured window. Native AERA contacts/companies
 * and synced provider records use the same pure matcher. Provider-local phone evidence remains in
 * canonical crossReferences; the API never exposes an external provider reference as a record id.
 */

const HOUR = 3_600_000
/** Pages of 100 native CRM records read per type; a larger CRM is matched on its first 5 000. */
const MAX_PAGES = 50
const PHONE_XREF = 'contact_phone'

export type CallFollowupResult = {
  hours: number
  items: CallWithoutDeal[]
  /** Owner of each matched native CRM party, keyed `type:id`, for record-level access checks. */
  owners: ReadonlyMap<string, string | null>
}

async function* crmRecords(crm: CrmStore, workspaceId: string, type: CrmObjectType) {
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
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
}

function phoneOf(record: CrmRecord): string | null {
  return record.objectType === 'contact' || record.objectType === 'company'
    ? normalizePhone(record.phone)
    : null
}

function providerPartyId(connectionId: string, ref: ProviderRef): string {
  return `${connectionId}:${ref.providerEntityType}:${ref.providerEntityId}`
}

function providerRecordPartyId(record: CanonicalRecord): string {
  return providerPartyId(record.connectionId, record.source)
}

function phoneEvidence(record: CanonicalRecord): string | null {
  const xref = record.crossReferences.find((item) => item.field === PHONE_XREF)
  return normalizePhone(xref?.value)
}

function addCanonicalFollowup(
  records: readonly CanonicalRecord[],
  wanted: ReadonlySet<string>,
  parties: FollowupParty[],
  deals: Map<string, FollowupDeal>,
) {
  const knownPartyIds = new Set<string>()
  for (const record of records) {
    if (record.deleted || (record.canonicalType !== 'customer' && record.canonicalType !== 'lead'))
      continue
    const phoneKey = phoneEvidence(record)
    if (!phoneKey || !wanted.has(phoneKey)) continue
    const id = providerRecordPartyId(record)
    parties.push({ type: 'external', id, phoneKey })
    knownPartyIds.add(id)
    // A provider lead itself satisfies “deal/lead created after the call”. Treat it as an outcome
    // attached to its own phone-bearing party so the pure matcher can apply the same time rules.
    if (record.canonicalType === 'lead')
      deals.set(`lead:${record.id}`, {
        id: `lead:${record.id}`,
        createdAt: record.occurredAt,
        parties: [{ type: 'external', id }],
      })
  }

  for (const record of records) {
    if (
      record.deleted ||
      !['opportunity', 'booking', 'order'].includes(record.canonicalType)
    )
      continue
    const refs = [record.relations.customer, record.relations.lead].filter(
      (ref): ref is ProviderRef => Boolean(ref),
    )
    const matched = refs
      .map((ref) => providerPartyId(record.connectionId, ref))
      .filter((id) => knownPartyIds.has(id))
      .map((id) => ({ type: 'external' as const, id }))
    if (matched.length === 0) continue
    deals.set(`synced:${record.id}`, {
      id: `synced:${record.id}`,
      createdAt: record.occurredAt,
      parties: matched,
    })
  }
}

export async function loadCallsWithoutDeal(
  repo: Pick<WorkspaceRepository, 'runSales' | 'listRecords'>,
  crm: CrmStore,
  workspace: Workspace,
  now: Date,
): Promise<CallFollowupResult> {
  const hours = clampHours(workspace.callFollowupHours)
  // Calls stay visible for the lookback window after their deadline, whatever the hours.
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
  const calls = documents
    .filter((doc): doc is CallDocument => doc.kind === 'call')
    .map((doc) => ({
      id: doc.id,
      phoneKey: doc.phoneKey ?? null,
      direction: doc.direction,
      outcome: doc.outcome,
      occurredAt: doc.occurredAt,
    }))
  const wanted = new Set(
    calls.filter((call) => call.direction === 'inbound' && call.phoneKey).map((c) => c.phoneKey!),
  )
  if (wanted.size === 0) return { hours, items: [], owners: new Map() }

  // Native CRM: retain only parties whose number actually called, then read their deals.
  const parties: FollowupParty[] = []
  const owners = new Map<string, string | null>()
  for (const type of ['contact', 'company'] as const)
    for await (const record of crmRecords(crm, workspace.id, type)) {
      const phoneKey = phoneOf(record)
      if (!phoneKey || !wanted.has(phoneKey)) continue
      parties.push({ type, id: record.id, phoneKey })
      owners.set(`${type}:${record.id}`, record.ownerUserId)
    }
  const deals = new Map<string, FollowupDeal>()
  for (const party of parties) {
    if (party.type === 'external') continue
    const page = await crm.listRecords(workspace.id, 'deal', {
      associatedWith: { type: party.type, id: party.id },
      sort: 'createdAt',
      direction: 'desc',
      limit: 100,
      deleted: 'exclude',
    })
    for (const deal of page.items) {
      const known = deals.get(deal.id) ?? { id: deal.id, createdAt: deal.createdAt, parties: [] }
      deals.set(deal.id, {
        ...known,
        parties: [...known.parties, { type: party.type, id: party.id }],
      })
    }
  }

  // Synced CRM: phone evidence is provider-local and never promoted into the identity graph.
  addCanonicalFollowup(await repo.listRecords(), wanted, parties, deals)

  return {
    hours,
    owners,
    items: findCallsWithoutDeal({
      calls,
      parties,
      deals: [...deals.values()],
      now,
      hours,
      excludedPhones: workspace.callFollowupExcludedPhones ?? [],
    }),
  }
}

export function registerCallFollowupRoutes(
  app: Hono<Env>,
  deps: {
    auth: AuthService
    store: TenantStore
    crm: CrmStore
    policies?: AccessPolicyStore
    now?: () => Date
  },
) {
  const now = deps.now ?? (() => new Date())
  app.get('/workspaces/:workspaceId/calls-without-deal', async (c) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, 'sales.read'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: 'sales.read' })
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    const result = await loadCallsWithoutDeal(repo, deps.crm, workspace, now())
    // The matched native contact/company is named only to members who may read that record.
    let visible = (_party: { type: 'contact' | 'company'; id: string }) => true
    if (deps.policies) {
      const loaded = await loadAccessActor(
        deps.policies.forWorkspace(workspaceId),
        userId,
        membership.role,
      )
      const filters = {
        contact: recordListFilter(loaded.actor, 'contact', loaded.teams, 'read'),
        company: recordListFilter(loaded.actor, 'company', loaded.teams, 'read'),
      }
      visible = (party) => {
        const filter = filters[party.type]
        if (filter.kind !== 'owned_by') return filter.kind === 'all'
        const owner = result.owners.get(`${party.type}:${party.id}`) ?? null
        return owner !== null && filter.ownerIds.includes(owner)
      }
    }
    // External provider refs stay server-side. Cabinet users with sales.read see the phone itself;
    // messengers get only the masked representation from the text composer.
    return c.json({
      hours: result.hours,
      items: result.items.map((item) => {
        const party = item.party
        return {
          ...item,
          party:
            party && party.type !== 'external' && visible(party)
              ? party
              : null,
          phone: `+${item.phoneKey}`,
        }
      }),
    })
  })
}

/**
 * Telegram extra alert for «звонок есть, сделки нет». Each number is reported once while it stays
 * without a deal; only members who may read sales get it, and only with masked numbers.
 */
export function callFollowupTelegramAlerts(crm: CrmStore, now: () => Date = () => new Date()) {
  return async (input: {
    repo: WorkspaceRepository
    workspace: Workspace
    role: Parameters<typeof workspaceRoleHasPermission>[0]
    lang: Lang
  }): Promise<ExtraAlert[]> => {
    if (!workspaceRoleHasPermission(input.role, 'sales.read')) return []
    const { hours, items } = await loadCallsWithoutDeal(input.repo, crm, input.workspace, now())
    if (items.length === 0) return []
    const keyed = items.map((item) => ({ key: alertKeyHash('call', item.phoneKey), item }))
    return [
      {
        keys: keyed.map(({ key }) => key),
        compose: (fresh) =>
          composeCallsWithoutDealAlert(
            input.workspace.name,
            keyed.filter(({ key }) => fresh.has(key)).map(({ item }) => item),
            hours,
            input.lang,
          ),
      },
    ]
  }
}
