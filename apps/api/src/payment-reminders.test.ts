import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let clock: Date
let sent: Array<{ to: string; subject: string; text: string }>

const workspace = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
const lines = [{ name: 'Работа', quantityMilli: 1000, unitPriceMinor: 9_600_000 }]

async function call(method: string, path: string, body?: unknown, token = owner) {
  const response = await ctx.app.request(`${workspace}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, json: (await response.json()) as Json }
}

async function travel(iso: string) {
  clock = new Date(iso)
  owner = (await ctx.auth.issueSession(DEMO_USER_ID, 'test')).accessToken
}

async function issued(email: string | null, dueDate: string) {
  const buyer = { name: 'ООО «Север-Трейд»', email, taxId: null }
  const draft = (
    await call('POST', '/commerce/invoices', { currency: 'RUB', buyer, lines, dueDate })
  ).json
  return (await call('POST', `/commerce/invoices/${draft.id}/issue`, { version: 1 })).json
}

const letter = { subject: 'Напоминание об оплате', text: 'Добрый день! Напоминаем про счёт.' }

describe('payment reminders', () => {
  beforeEach(async () => {
    clock = new Date('2026-10-20T09:00:00.000Z')
    sent = []
    ctx = await bootstrapDemoApi({
      now: () => clock,
      reminderMail: async (input) => {
        sent.push(input)
        return { acceptanceId: `acc_${sent.length}` }
      },
    })
    const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    owner = ((await session.json()) as AuthSessionDto).accessToken
  })

  it('lists only overdue invoices with money owed, and sends one reminder a week', async () => {
    const overdue = await issued('oleg@sever.example', '2026-10-21')
    await issued('later@sever.example', '2026-11-30')
    const noEmail = await issued(null, '2026-10-21')
    await travel('2026-10-29T09:00:00.000Z')

    const list = await call('GET', '/payment-reminders')
    expect(list.status).toBe(200)
    expect(list.json.sendingAvailable).toBe(true)
    expect(list.json.due.map((row: Json) => row.invoiceId).sort()).toEqual(
      [overdue.id, noEmail.id].sort(),
    )
    const row = list.json.due.find((item: Json) => item.invoiceId === overdue.id)
    expect(row).toMatchObject({
      daysOverdue: 8,
      balanceMinor: 9_600_000,
      blockedBy: null,
      lastRemindedAt: null,
    })
    expect(list.json.due.find((item: Json) => item.invoiceId === noEmail.id).blockedBy).toBe(
      'no_email',
    )

    const send = await call('POST', `/payment-reminders/${overdue.id}`, letter)
    expect(send.status).toBe(200)
    expect(sent).toEqual([{ workspaceId: DEMO_WORKSPACE_ID, to: 'oleg@sever.example', ...letter }])

    const again = await call('POST', `/payment-reminders/${overdue.id}`, letter)
    expect(again.json.error.code).toBe('RECENTLY_REMINDED')
    expect((await call('POST', `/payment-reminders/${noEmail.id}`, letter)).json.error.code).toBe(
      'NO_EMAIL',
    )

    const after = await call('GET', '/payment-reminders')
    expect(after.json.due.find((item: Json) => item.invoiceId === overdue.id).blockedBy).toBe(
      'recently_reminded',
    )
    expect(after.json.sent[0]).toMatchObject({
      invoiceId: overdue.id,
      buyerName: 'ООО «Север-Трейд»',
    })

    await travel('2026-11-06T09:00:00.000Z')
    expect((await call('POST', `/payment-reminders/${overdue.id}`, letter)).status).toBe(200)
    expect(sent).toHaveLength(2)
  })

  it('sends one letter when two approvals for the same invoice overlap', async () => {
    const overdue = await issued('oleg@sever.example', '2026-10-21')
    await travel('2026-10-29T09:00:00.000Z')
    const [first, second] = await Promise.all([
      call('POST', `/payment-reminders/${overdue.id}`, letter),
      call('POST', `/payment-reminders/${overdue.id}`, letter),
    ])
    expect([first.status, second.status].sort()).toEqual([200, 409])
    expect(sent).toHaveLength(1)
  })

  it('refuses a reminder for an invoice that is not overdue or an empty letter', async () => {
    const future = await issued('later@sever.example', '2026-11-30')
    expect((await call('POST', `/payment-reminders/${future.id}`, letter)).json.error.code).toBe(
      'NOT_OVERDUE',
    )
    expect(
      (await call('POST', `/payment-reminders/${future.id}`, { subject: '', text: 'x' })).status,
    ).toBe(400)
    expect(sent).toEqual([])
  })
})
