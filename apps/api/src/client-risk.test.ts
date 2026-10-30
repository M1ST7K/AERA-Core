import type { AuthSessionDto } from '@aera/contracts'
import {
  MemoryCrmStore,
  MemoryNotificationStore,
  type CommerceBookStore,
  type ServiceDeskStore,
} from '@aera/db'
import type {
  BillingReader,
  CommercePayment,
  CustomerSubscription,
  Invoice,
  OnboardingReader,
} from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import {
  clientRiskTelegramAlerts,
  composeClientRiskAlert,
  crmIdentityAccess,
  loadClientRisk,
  runClientRiskActions,
} from './client-risk'
import { NotificationCenter, runNotificationSweep } from './notifications'

const NOW = new Date('2026-10-30T12:00:00.000Z')
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString()
const day = (iso: string) => iso.slice(0, 10)

// Only the fields the assessment reads; the rest of the commerce documents is irrelevant here.
const subscription = (patch: Partial<CustomerSubscription>) =>
  ({
    id: 'sub_1',
    status: 'active',
    interval: 'month',
    startDate: day(daysAgo(300)),
    nextInvoiceDate: day(daysAgo(-10)),
    cancelledAt: null,
    companyId: null,
    contactId: null,
    dealId: null,
    ownerId: 'user_sub_owner',
    ...patch,
  }) as CustomerSubscription
const invoice = (patch: Partial<Invoice>) =>
  ({
    id: 'inv_1',
    status: 'issued',
    dueDate: day(daysAgo(30)),
    companyId: null,
    contactId: null,
    dealId: null,
    ...patch,
  }) as Invoice
const payment = (patch: Partial<CommercePayment>) =>
  ({
    id: 'pay_1',
    invoiceId: 'inv_1',
    kind: 'payment',
    amountMinor: 10_000,
    currency: 'RUB',
    receivedAt: daysAgo(10),
    voidedAt: null,
    ...patch,
  }) as CommercePayment

function commerceOf(objects: {
  subscription?: CustomerSubscription[]
  invoice?: Invoice[]
  payment?: CommercePayment[]
}): CommerceBookStore {
  return {
    all: async (_workspaceId: string, type: keyof typeof objects) => objects[type] ?? [],
  } as unknown as CommerceBookStore
}

const noDesk = (
  ids: {
    companyId: string | null
    id: string
    contactId?: string | null
    resolutionDueAt?: string
  }[] = [],
) =>
  ({
    listTickets: async () => ({
      items: ids.map((t) => ({ contactId: null, resolutionDueAt: daysAgo(1), ...t })),
      nextCursor: null,
    }),
  }) as unknown as ServiceDeskStore

async function contact(primaryCompanyId: string | null) {
  const at = NOW.toISOString()
  companies += 1
  const id = `ct_test_${companies}`
  await crm.insertRecord(
    {
      id,
      workspaceId: DEMO_WORKSPACE_ID,
      objectType: 'contact',
      firstName: 'Анна',
      lastName: null,
      email: null,
      phone: null,
      jobTitle: null,
      primaryCompanyId,
      ownerUserId: null,
      properties: {},
      tagIds: [],
      version: 1,
      createdAt: at,
      updatedAt: at,
      createdBy: null,
      updatedBy: null,
      deletedAt: null,
    } as never,
    [],
  )
  return id
}

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let crm: MemoryCrmStore
let companies = 0

async function company(
  name: string,
  ownerUserId: string | null = null,
  deletedAt: string | null = null,
) {
  const at = NOW.toISOString()
  companies += 1
  const id = `co_test_${companies}`
  await crm.insertRecord(
    {
      id,
      workspaceId: DEMO_WORKSPACE_ID,
      objectType: 'company',
      name,
      domain: null,
      industry: null,
      phone: null,
      ownerUserId,
      properties: {},
      tagIds: [],
      version: 1,
      createdAt: at,
      updatedAt: at,
      createdBy: null,
      updatedBy: null,
      deletedAt,
    },
    [],
  )
  return id
}

beforeEach(async () => {
  ctx = await bootstrapDemoApi({ now: () => NOW })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
  crm = new MemoryCrmStore()
})

describe('client risk', () => {
  it('groups commerce documents by client and names them from the CRM', async () => {
    const romashka = await company('Ромашка', 'user_manager')
    const commerce = commerceOf({
      subscription: [subscription({ companyId: romashka })],
      invoice: [
        invoice({ id: 'inv_1', companyId: romashka }),
        invoice({ id: 'inv_draft', status: 'draft', companyId: romashka }),
        invoice({ id: 'inv_nobody' }),
      ],
      payment: [
        payment({ invoiceId: 'inv_1' }),
        payment({ id: 'pay_void', invoiceId: 'inv_1', voidedAt: daysAgo(1) }),
      ],
    })
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const workspace = await repo.getWorkspace()
    const { items } = await loadClientRisk(
      { commerce, crm, desk: noDesk([{ companyId: romashka, id: 'tk_1' }]) },
      repo,
      workspace,
      NOW,
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      ref: { type: 'company', id: romashka },
      name: 'Ромашка',
      ownerId: 'user_manager',
      state: 'at_risk',
      paid: { currency: 'RUB', recentMinor: 10_000, previousMinor: 0 },
    })
    expect(items[0]!.reasons.map((reason) => reason.code)).toEqual([
      'overdue_invoice',
      'breached_tickets',
    ])
  })

  it('takes the owner from the CRM only, not from who created the subscription', async () => {
    const nobody = await company('Без ответственного')
    const commerce = commerceOf({
      subscription: [subscription({ companyId: nobody })],
      invoice: [invoice({ id: 'inv_1', companyId: nobody })],
    })
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const workspace = await repo.getWorkspace()
    const { items } = await loadClientRisk({ commerce, crm }, repo, workspace, NOW)
    expect(items[0]).toMatchObject({ name: 'Без ответственного', ownerId: null })
    const deps = { commerce, crm, isActiveMember: async () => true }
    await runClientRiskActions(deps, repo, workspace, 'ru', NOW)
    const tasks = await repo.work().read((engine) => engine.snapshot().tasks)
    // Unassigned, so seen by others: the task names no CRM record either.
    expect(tasks[0]).toMatchObject({
      ownerId: null,
      title: 'Клиент в риске оттока: клиент без имени',
    })
  })

  it('names a CRM client only to members who may read that record', async () => {
    const mine = await company('Своя', 'user_member')
    const other = await company('Чужая', 'user_manager')
    const commerce = commerceOf({
      invoice: [
        invoice({ id: 'inv_1', companyId: mine }),
        invoice({ id: 'inv_2', companyId: other }),
      ],
    })
    // The member may read only the companies they own.
    const own = { read: 'own', create: 'own', update: 'own', delete: 'none', export: 'none' }
    const policies = {
      forWorkspace: () => ({
        listTeams: async () => [],
        listRecordPermissionSets: async () => [
          { id: 'ps_own', workspaceId: DEMO_WORKSPACE_ID, name: 'Свои', grants: { company: own } },
        ],
        listAssignments: async () => [
          { workspaceId: DEMO_WORKSPACE_ID, userId: 'user_member', permissionSetId: 'ps_own' },
        ],
      }),
    } as never
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const workspace = await repo.getWorkspace()
    const visible = await crmIdentityAccess(policies, DEMO_WORKSPACE_ID, 'user_member', 'member')
    const { items } = await loadClientRisk({ commerce, crm }, repo, workspace, NOW)
    expect(items.filter(visible).map((item) => item.name)).toEqual(['Своя'])
    const ownerSees = await crmIdentityAccess(policies, DEMO_WORKSPACE_ID, DEMO_USER_ID, 'owner')
    expect(items.filter(ownerSees)).toHaveLength(2)

    const [alert] = await clientRiskTelegramAlerts(
      { commerce, crm, policies },
      () => NOW,
    )({
      repo,
      workspace,
      userId: 'user_member',
      role: 'member',
      lang: 'ru',
    })
    const text = alert!.compose(new Set(alert!.keys))
    expect(text).toContain('<b>Своя</b>')
    expect(text).not.toContain('Чужая')
    expect(text).toContain('<b>Клиент</b>')
  })

  it('keeps a deleted CRM company unnamed and unowned', async () => {
    const gone = await company('Удалённая', 'user_manager', daysAgo(1))
    const commerce = commerceOf({ invoice: [invoice({ id: 'inv_1', companyId: gone })] })
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const workspace = await repo.getWorkspace()
    const { items } = await loadClientRisk({ commerce, crm }, repo, workspace, NOW)
    expect(items[0]).toMatchObject({ ref: { id: gone }, name: null, ownerId: null })
  })

  it('counts a contact of a company as that company', async () => {
    const romashka = await company('Ромашка')
    const anna = await contact(romashka)
    const commerce = commerceOf({
      invoice: [
        invoice({ id: 'inv_1', companyId: romashka }),
        invoice({ id: 'inv_2', contactId: anna }),
      ],
    })
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const workspace = await repo.getWorkspace()
    const { items } = await loadClientRisk(
      { commerce, crm, desk: noDesk([{ companyId: null, contactId: anna, id: 'tk_1' }]) },
      repo,
      workspace,
      NOW,
    )
    expect(items.map((item) => item.ref)).toEqual([{ type: 'company', id: romashka }])
    expect(items[0]!.reasons.map((reason) => reason.code)).toContain('breached_tickets')
  })

  it('reads every ticket page and counts only a missed resolution deadline', async () => {
    const romashka = await company('Ромашка')
    const commerce = commerceOf({ subscription: [subscription({ companyId: romashka })] })
    const pages = 12
    let read = 0
    const desk = {
      listTickets: async () => {
        read += 1
        const last = read === pages
        return {
          items: last
            ? [
                {
                  id: 'tk_late',
                  companyId: romashka,
                  contactId: null,
                  resolutionDueAt: daysAgo(1),
                },
                {
                  id: 'tk_first',
                  companyId: romashka,
                  contactId: null,
                  resolutionDueAt: daysAgo(-2),
                },
              ]
            : [],
          nextCursor: last ? null : `c${read}`,
        }
      },
    } as unknown as ServiceDeskStore
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const workspace = await repo.getWorkspace()
    const { items } = await loadClientRisk({ commerce, crm, desk }, repo, workspace, NOW)
    expect(read).toBe(pages)
    const reason = items[0]!.reasons.find((item) => item.code === 'breached_tickets')
    expect(reason).toEqual({ code: 'breached_tickets', ticketIds: ['tk_late'] })
  })

  it('keeps a long task body within the work engine limit', async () => {
    const romashka = await company('Ромашка')
    const commerce = commerceOf({
      invoice: Array.from({ length: 200 }, (_, i) =>
        invoice({ id: `inv_${i}`, companyId: romashka, dueDate: day(daysAgo(59)) }),
      ),
    })
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const workspace = await repo.getWorkspace()
    const deps = { commerce, crm, isActiveMember: async () => false }
    const signals = await runClientRiskActions(deps, repo, workspace, 'ru', NOW)
    expect(signals).toHaveLength(1)
    const tasks = await repo.work().read((engine) => engine.snapshot().tasks)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]!.body!.length).toBeLessThanOrEqual(4000)
  })

  it('creates one task per risk episode for the manager and returns cabinet signals', async () => {
    const romashka = await company('Ромашка', DEMO_USER_ID)
    const commerce = commerceOf({ invoice: [invoice({ companyId: romashka })] })
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const workspace = await repo.getWorkspace()
    const deps = { commerce, crm, isActiveMember: async (id: string) => id === DEMO_USER_ID }
    const first = await runClientRiskActions(deps, repo, workspace, 'ru', NOW)
    const again = await runClientRiskActions(deps, repo, workspace, 'ru', NOW)
    expect(first).toEqual(again)
    expect(first).toEqual([
      {
        key: expect.stringMatching(/^client-risk:[0-9a-f]{24}$/),
        // Every member with commerce.read gets the notice, so it names no CRM record.
        title: 'Клиент в риске оттока',
        body: 'счёт просрочен на 30 дн.',
        link: `/records/organizations/${romashka}`,
        permission: 'commerce.read',
      },
    ])
    const tasks = await repo.work().read((engine) => engine.snapshot().tasks)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({
      title: 'Клиент в риске оттока: Ромашка',
      type: 'call',
      ownerId: DEMO_USER_ID,
      origin: 'system',
      status: 'open',
    })
    const links = await repo.work().read((engine) => engine.snapshot().links)
    expect(links).toContainEqual(
      expect.objectContaining({ fromId: tasks[0]!.id, toType: 'company', toId: romashka }),
    )
  })

  it('serves the list with counts and follows the workspace rules', async () => {
    const res = async (method: string, path: string, body?: unknown) => {
      const response = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}${path}`, {
        method,
        headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      return { status: response.status, body: await response.json() }
    }
    const list = await res('GET', '/client-risk')
    expect(list.status).toBe(200)
    expect(list.body).toMatchObject({
      counts: { onboarding: 0, active: 0, declining: 0, renewal: 0, at_risk: 0 },
      items: [],
    })
    expect(list.body.rules.overdueDays).toBe(14)

    const patched = await res('PATCH', '', { clientRiskRules: { overdueDays: 7, npsAtMost: null } })
    expect(patched.status).toBe(200)
    expect((await res('GET', '/client-risk')).body.rules).toMatchObject({
      overdueDays: 7,
      npsAtMost: null,
      silenceDays: 60,
    })
    const bad = await res('PATCH', '', { clientRiskRules: { overdueDays: 0 } })
    expect(bad.status).toBe(400)
    expect(bad.body.error.fields).toEqual({ 'clientRiskRules.overdueDays': 'INVALID' })
    expect((await res('PATCH', '', { clientRiskRules: null })).status).toBe(200)
    expect((await res('GET', '/client-risk')).body.rules.overdueDays).toBe(14)
  })

  it('keeps private clients unnamed in Telegram', async () => {
    const romashka = await company('Ромашка')
    const commerce = commerceOf({
      invoice: [
        invoice({ id: 'inv_1', companyId: romashka }),
        invoice({ id: 'inv_2', contactId: 'ct_person' }),
      ],
    })
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const workspace = await repo.getWorkspace()
    const [alert] = await clientRiskTelegramAlerts(
      { commerce, crm },
      () => NOW,
    )({
      repo,
      workspace,
      userId: 'user_member',
      role: 'member',
      lang: 'ru',
    })
    const text = alert!.compose(new Set(alert!.keys))
    expect(alert!.keys).toHaveLength(2)
    expect(text).toContain('<b>Ромашка</b>')
    expect(text).toContain('Клиент — физлицо')
    expect(text).not.toContain('ct_person')
    expect(composeClientRiskAlert('A', [], 'en')).toContain('Clients at risk of churn')
  })

  it('keeps the Telegram alert within the message limit', async () => {
    const many = Array.from({ length: 160 }, (_, i) => ({
      code: 'overdue_invoice' as const,
      invoiceId: `inv_${i}`,
      days: 59,
    }))
    const clients = Array.from({ length: 10 }, (_, i) => ({
      ref: { type: 'company' as const, id: `co_${i}` },
      name: `Компания ${i} ${'длинное название '.repeat(10)}`,
      reasons: many,
    })) as never[]
    for (const lang of ['ru', 'en'] as const) {
      const text = composeClientRiskAlert('Ромашка', clients, lang)
      expect(text.length).toBeLessThanOrEqual(4096)
      expect(text).toMatch(lang === 'ru' ? /и ещё \d+/ : /and \d+ more/)
    }
  })

  it('delivers extra signals to members whose role allows them, once', async () => {
    const center = new NotificationCenter(
      new MemoryNotificationStore(),
      undefined,
      () => NOW,
      async () => 'sent',
    )
    const options = {
      tenantStore: ctx.runtime.store,
      center,
      billing: { getSubscriptionAccess: async () => undefined } as unknown as BillingReader,
      onboarding: {
        getWorkspaceOnboarding: async () => ({ stage: 'activated' }),
        getTrialGrantForWorkspace: async () => undefined,
        getTrialGrantForGrantee: async () => undefined,
      } as unknown as OnboardingReader,
      extraSignals: async () => [
        {
          key: 'x:1',
          title: 'Сигнал',
          body: 'текст',
          link: '/a',
          permission: 'commerce.read' as const,
        },
        {
          key: 'x:2',
          title: 'Скрытый',
          body: 'текст',
          link: '/b',
          permission: 'billing.manage' as const,
        },
      ],
    }
    await ctx.auth.store.ensureUser({
      id: 'user_member',
      email: 'member@aera.invalid',
      displayName: 'M',
      createdAt: NOW.toISOString(),
      emailVerifiedAt: NOW.toISOString(),
    })
    await ctx.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: 'user_member',
      role: 'member',
    })
    await runNotificationSweep(options, NOW)
    await runNotificationSweep(options, NOW)
    const titles = async (userId: string) =>
      (await center.store.listNotifications(userId, 50)).items
        .filter((item) => item.kind === 'signal')
        .map((item) => item.title)
    // The owner may do everything; a member may read the commerce book, not manage billing.
    expect(await titles(DEMO_USER_ID)).toEqual(expect.arrayContaining(['Сигнал', 'Скрытый']))
    expect((await titles(DEMO_USER_ID)).filter((title) => title === 'Сигнал')).toHaveLength(1)
    expect(await titles('user_member')).toContain('Сигнал')
    expect(await titles('user_member')).not.toContain('Скрытый')
  })
})
