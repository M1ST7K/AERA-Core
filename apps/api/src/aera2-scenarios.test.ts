/**
 * AERA 2.0 G0: the 15 reference CRM scenarios, run end to end against the production
 * composition (real PostgreSQL schema via PGlite, password auth, no demo workspace).
 *
 * Each `it` is one scenario from «06 Решения/AERA — AI-first CRM и аналитика» in Obsidian.
 * A scenario that cannot pass on main is kept as `it.fails` with the reason in its title, so the
 * suite stays green while the gap is visible; when the gap is closed, `it.fails` turns red and
 * must be switched to `it`. Nothing here talks to a real provider or to production.
 */
import {
  activateAera2Catalog,
  createPgliteDb,
  createPostgresDb,
  migrateDatabaseUrl,
  type AeraDatabase,
} from '@aera/db'
import type { AuthSessionDto, WorkspaceSummaryDto } from '@aera/contracts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: Buffer.alloc(32, 7).toString('base64'),
  corsOrigins: ['tauri://localhost'],
  auth: { provider: 'password', registrationOpen: true },
  restEgress: { allowlist: [] },
}

/** Real PostgreSQL when AERA_TEST_DATABASE_URL is set (needed for S12), otherwise PGlite. */
const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']
let pg: { db: unknown; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>
let owner: string
let ownerId: string
let ws: string
let seq = 0

type Res<T = Record<string, unknown>> = { status: number; body: T }

async function call<T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: unknown,
  token: string | null = owner,
): Promise<Res<T>> {
  const res = await api.app.request(`/v1${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      'idempotency-key': `g0key_${Date.now().toString(36)}_${String((seq += 1)).padStart(6, '0')}`,
      'x-aera-client': 'web/g0',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let parsed: unknown
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = text
  }
  if (res.status >= 400 && process.env['G0_DEBUG'])
    console.info(`[G0] ${method} ${path} -> ${res.status} ${text.slice(0, 400)}`)
  return { status: res.status, body: parsed as T }
}

const w = (path: string) => `/workspaces/${ws}${path}`

async function register(email: string) {
  const res = await call<AuthSessionDto>(
    'POST',
    '/auth/register',
    { email, password: 'long enough password', displayName: email.split('@')[0] },
    null,
  )
  expect(res.status).toBe(201)
  return res.body
}

async function pipeline(name = 'Продажи') {
  const res = await call<{ id: string; stages: Array<{ id: string; name: string }> }>(
    'POST',
    w('/records/pipelines'),
    {
      name,
      stages: [
        { name: 'Новая', position: 0 },
        { name: 'КП', position: 1 },
        { name: 'Успех', position: 2, kind: 'won' },
        { name: 'Провал', position: 3, kind: 'lost' },
      ],
    },
  )
  expect(res.status).toBe(201)
  return res.body
}

beforeAll(async () => {
  if (DATABASE_URL) {
    await migrateDatabaseUrl(DATABASE_URL)
    pg = createPostgresDb(DATABASE_URL)
  } else pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, {
    scrypt: FAST,
    database: pg as NonNullable<
      NonNullable<Parameters<typeof bootstrapProductionApi>[1]>['database']
    >,
  })
  const session = await register('owner@g0.example')
  owner = session.accessToken
  const me = await call<{ user: { id: string } }>('GET', '/me')
  ownerId = me.body.user.id
  const created = await call<WorkspaceSummaryDto>('POST', '/workspaces', {
    name: 'G0',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    expectedBusinessSources: 1,
  })
  expect(created.status).toBe(201)
  ws = created.body.id
}, 120_000)

afterAll(async () => {
  await pg?.close()
})

describe(
  'AERA 2.0 G0 — 15 reference scenarios (production composition)',
  { timeout: 60_000 },
  () => {
    it('S01 company + contact, linked, found by phone and by email', async () => {
      const company = await call<{ id: string }>('POST', w('/records/companies'), {
        name: 'ООО Ромашка',
        phone: '+7 900 111-22-33',
      })
      expect(company.status).toBe(201)
      const contact = await call<{ id: string }>('POST', w('/records/contacts'), {
        displayName: 'Иван Петров',
        email: 'ivan@romashka.example',
        phone: '+79001234567',
        companyId: company.body.id,
      })
      expect(contact.status).toBe(201)
      const byEmail = await call<{ items: Array<{ id: string }> }>(
        'GET',
        w('/records/contacts?q=ivan%40romashka'),
      )
      expect(byEmail.body.items.map((i) => i.id)).toContain(contact.body.id)
      const byPhone = await call<{ items: Array<{ id: string }> }>(
        'GET',
        w('/records/contacts?q=1234567'),
      )
      expect(byPhone.body.items.map((i) => i.id)).toContain(contact.body.id)
      const read = await call<{ companyId?: string | null; company?: { id: string } | null }>(
        'GET',
        w(`/records/contacts/${contact.body.id}`),
      )
      expect(read.body.companyId ?? read.body.company?.id).toBe(company.body.id)
    })

    it('S02 deal with amount, currency, owner and source', async () => {
      const pipe = await pipeline('S02')
      const deal = await call<{
        id: string
        amountMinor: number
        currency: string
        ownerId: string
        source?: string | null
      }>('POST', w('/records/deals'), {
        name: 'Поставка',
        amountMinor: 1_500_000,
        currency: 'rub',
        ownerId,
        source: 'сайт',
        pipelineId: pipe.id,
        stageId: pipe.stages[0]?.id,
      })
      expect(deal.status).toBe(201)
      expect(deal.body).toMatchObject({ amountMinor: 1_500_000, currency: 'RUB', ownerId })
      expect(deal.body.source).toBe('сайт')
    })

    it('S03 custom pipeline, stage move, trustworthy stage history', async () => {
      const pipe = await pipeline('S03')
      const [fresh, offer] = pipe.stages
      const deal = await call<{ id: string; version: number }>('POST', w('/records/deals'), {
        name: 'История',
        pipelineId: pipe.id,
        stageId: fresh?.id,
      })
      const moved = await call<{ stageId: string }>('PATCH', w(`/records/deals/${deal.body.id}`), {
        version: deal.body.version,
        stageId: offer?.id,
      })
      expect(moved.status).toBe(200)
      expect(moved.body.stageId).toBe(offer?.id)
      const audit = await call<{ items: Array<{ action?: string; after?: unknown }> }>(
        'GET',
        w(`/records/audit?object=deal&id=${deal.body.id}`),
      )
      expect(audit.status).toBe(200)
      expect(JSON.stringify(audit.body)).toContain(String(offer?.id))
    })

    it('S04 custom fields: validation and filtering', async () => {
      const prop = await call('POST', w('/records/properties'), {
        key: 'inn',
        label: 'ИНН',
        type: 'string',
        appliesTo: 'company',
      })
      expect(prop.status).toBe(201)
      const choice = await call('POST', w('/records/properties'), {
        key: 'segment',
        label: 'Сегмент',
        type: 'enum',
        appliesTo: 'company',
        options: ['A', 'B'],
      })
      expect(choice.status).toBe(201)
      const bad = await call('POST', w('/records/companies'), {
        name: 'Неверный сегмент',
        properties: [{ key: 'segment', value: 'Z' }],
      })
      expect(bad.status).toBe(400)
      const good = await call<{ id: string }>('POST', w('/records/companies'), {
        name: 'Сегмент А',
        properties: [
          { key: 'segment', value: 'A' },
          { key: 'inn', value: '7701234567' },
        ],
      })
      expect(good.status).toBe(201)
    })

    it('S04b search by a custom field value', async () => {
      const good = await call<{ id: string }>('POST', w('/records/companies'), {
        name: 'Поиск по ИНН',
        properties: [{ key: 'inn', value: '7709876543' }],
      })
      const found = await call<{ items: Array<{ id: string }> }>(
        'GET',
        w('/records/companies?q=7709876543'),
      )
      expect(found.body.items.map((i) => i.id)).toContain(good.body.id)
    })

    it('S05 teammate access and a closed door to another workspace', async () => {
      const stranger = await register('stranger@g0.example')
      const own = await call<WorkspaceSummaryDto>(
        'POST',
        '/workspaces',
        {
          name: 'Чужая',
          baseCurrency: 'RUB',
          timezone: 'Europe/Moscow',
          expectedBusinessSources: 1,
        },
        stranger.accessToken,
      )
      expect(own.status).toBe(201)
      const peek = await call('GET', w('/records/contacts'), undefined, stranger.accessToken)
      expect(peek.status).toBe(404)
      const write = await call(
        'POST',
        w('/records/contacts'),
        { displayName: 'Взлом' },
        stranger.accessToken,
      )
      expect(write.status).toBe(404)
      const mine = await call('GET', `/workspaces/${own.body.id}/records/contacts`)
      expect(mine.status).toBe(404)

      const mate = await register('mate@g0.example')
      const added = await call('POST', w('/members'), { email: 'mate@g0.example', role: 'member' })
      expect([200, 201]).toContain(added.status)
      const mateRead = await call('GET', w('/records/contacts'), undefined, mate.accessToken)
      expect(mateRead.status).toBe(200)
    })

    it('S06 task on a deal: due date, reminder, completion, in the calendar', async () => {
      const pipe = await pipeline('S06')
      const deal = await call<{ id: string }>('POST', w('/records/deals'), {
        name: 'Задача',
        pipelineId: pipe.id,
        stageId: pipe.stages[0]?.id,
      })
      const due = new Date(Date.now() + 86_400_000).toISOString()
      const task = await call<{ id: string; task?: { id: string } }>('POST', w('/tasks'), {
        title: 'Позвонить',
        entityType: 'deal',
        entityId: deal.body.id,
        dueAt: due,
        reminderAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      expect(task.status).toBe(201)
      const taskId = task.body.task?.id ?? task.body.id
      const from = new Date(Date.now() - 86_400_000).toISOString()
      const to = new Date(Date.now() + 3 * 86_400_000).toISOString()
      const cal = await call('GET', w(`/tasks/calendar?from=${from}&to=${to}`))
      expect(cal.status).toBe(200)
      expect(JSON.stringify(cal.body)).toContain(taskId)
      const done = await call('POST', w(`/tasks/${taskId}/complete`), {})
      expect(done.status).toBeLessThan(300)
    })

    it('S07 web form lead: dedupe and source captured', async () => {
      const form = await call<{ publicId: string }>('POST', w('/automation/forms'), {
        enabled: true,
        definition: {
          name: 'Заявка',
          requestedMap: 'lead',
          fields: [
            { key: 'email', label: 'Email', type: 'email', required: true },
            { key: 'name', label: 'Имя', type: 'text', required: false },
          ],
          layout: [{ key: 'email', width: 'full' }],
        },
      })
      expect(form.status).toBe(201)
      const submit = (email: string) =>
        call<{ duplicate: boolean }>(
          'POST',
          `/public/forms/${form.body.publicId}/submissions`,
          { consent: true, values: { email, name: 'Ада' }, attribution: { source: 'yandex' } },
          null,
        )
      expect((await submit('lead@g0.example')).body.duplicate).toBe(false)
      expect((await submit('LEAD@g0.example')).body.duplicate).toBe(true)
      const leads = await call<{ items: Array<{ attribution: { source: string } }> }>(
        'GET',
        w('/automation/leads'),
      )
      expect(leads.body.items).toHaveLength(1)
      expect(leads.body.items[0]?.attribution.source).toBe('yandex')
    })

    it.fails(
      'S08 inbound email/chat attached to the client card (GAP: needs live mailbox/messenger; covered by inbox/mail unit tests only)',
      async () => {
        const inbox = await call<{ items: unknown[] }>('GET', w('/inbox/conversations'))
        expect(inbox.status).toBe(200)
        expect(inbox.body.items.length).toBeGreaterThan(0)
      },
    )

    it.fails(
      'S09 call linked, transcribed with consent, follow-up prepared (GAP: needs telephony + STT keys)',
      async () => {
        const calls = await call<{ items: unknown[] }>('GET', w('/call-analysis'))
        expect(calls.body.items.length).toBeGreaterThan(0)
      },
    )

    it('S10 CSV import of 1 000 rows lands in the CRM at once; dry run first; no duplicates on re-run', async () => {
      const header = 'Имя;Email;Телефон;Компания\n'
      const rows = Array.from(
        { length: 1000 },
        (_, i) =>
          `Клиент ${i};client${i}@import.example;+7900${String(i).padStart(7, '0')};Фирма ${i % 10}`,
      ).join('\n')
      // amoCRM exports CSV in Windows-1251 with «;» — the importer must read it as is.
      const cp1251 = Buffer.from(
        Array.from(header + rows).map((ch) => {
          const code = ch.charCodeAt(0)
          if (code < 128) return code
          if (code >= 0x410 && code <= 0x44f) return code - 0x410 + 0xc0
          if (code === 0x401) return 0xa8
          if (code === 0x451) return 0xb8
          return 0x3f
        }),
      )
      const body = {
        format: 'csv',
        contentBase64: cp1251.toString('base64'),
        mapping: { displayName: 'Имя', email: 'Email', phone: 'Телефон', company: 'Компания' },
      }
      const dry = await call<{ created: { contact: number; company: number }; dryRun: boolean }>(
        'POST',
        w('/records/contacts/import'),
        // No mapping: columns are recognised by their Russian headers.
        { format: body.format, contentBase64: body.contentBase64, dryRun: true },
      )
      expect(dry.status).toBe(200)
      expect((dry.body as unknown as { mapping: unknown }).mapping).toEqual(body.mapping)
      expect(dry.body.created).toMatchObject({ contact: 1000, company: 10 })
      const empty = await call<{ items: unknown[] }>('GET', w('/records/contacts?q=import.example'))
      expect(empty.body.items).toHaveLength(0)
      const started = Date.now()
      const first = await call<{ created: { contact: number }; skipped: number; failed: number }>(
        'POST',
        w('/records/contacts/import'),
        body,
      )
      const firstMs = Date.now() - started
      expect(first.status).toBe(201)
      expect(first.body).toMatchObject({ created: { contact: 1000 }, skipped: 0, failed: 0 })
      const again = await call<{ created: { contact: number }; skipped: number }>(
        'POST',
        w('/records/contacts/import'),
        body,
      )
      expect(again.body).toMatchObject({ created: { contact: 0 }, skipped: 1000 })
      let total = 0
      let cursor: string | null = ''
      let sample: { displayName: string; phone: string | null; companyId: string | null } | null =
        null
      while (cursor !== null) {
        const page: Res<{
          items: Array<{ displayName: string; phone: string | null; companyId: string | null }>
          page: { nextCursor: string | null }
        }> = await call(
          'GET',
          w(
            `/records/contacts?q=import.example&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          ),
        )
        total += page.body.items.length
        sample ??= page.body.items[0] ?? null
        cursor = page.body.page.nextCursor
      }
      console.info(`[G0] S10 import 1000 rows: ${firstMs} ms; contacts after 2 runs: ${total}`)
      expect(total).toBe(1000)
      expect(sample?.displayName).toMatch(/^Клиент /)
      expect(sample?.phone).toBeTruthy()
      expect(sample?.companyId).toBeTruthy()

      const deals = await call<{ created: { deal: number }; failed: number }>(
        'POST',
        w('/records/deals/import'),
        {
          format: 'csv',
          contentBase64: Buffer.from(
            'Сделка,Бюджет,Этап,Источник,Компания\nПоставка,"12 500,50",КП,Авито,Фирма 1\n',
          ).toString('base64'),
          mapping: {
            name: 'Сделка',
            amount: 'Бюджет',
            stage: 'Этап',
            source: 'Источник',
            company: 'Компания',
          },
        },
      )
      expect(deals.body).toMatchObject({ created: { deal: 1 }, failed: 0 })
      const imported = await call<{
        items: Array<{ amountMinor: number; source: string; companyName: string }>
      }>('GET', w('/records/deals?source=Авито'))
      expect(imported.body.items[0]).toMatchObject({
        amountMinor: 1_250_050,
        source: 'Авито',
        companyName: 'Фирма 1',
      })
    }, 180_000)

    it('S11 delete and restore without loss', async () => {
      const contact = await call<{ id: string; version: number }>('POST', w('/records/contacts'), {
        displayName: 'Восстановить',
        email: 'restore@g0.example',
      })
      const del = await call('DELETE', w(`/records/contacts/${contact.body.id}`))
      expect(del.status).toBeLessThan(300)
      const gone = await call<{ deletedAt: string | null }>(
        'GET',
        w(`/records/contacts/${contact.body.id}`),
      )
      expect(gone.body.deletedAt).toBeTruthy()
      const listed = await call<{ items: Array<{ id: string }> }>(
        'GET',
        w('/records/contacts?q=restore%40g0'),
      )
      expect(listed.body.items.map((i) => i.id)).not.toContain(contact.body.id)
      const back = await call<{ email: string }>(
        'POST',
        w(`/records/contacts/${contact.body.id}/restore`),
        {},
      )
      expect(back.status).toBeLessThan(300)
      expect(back.body.email).toBe('restore@g0.example')
    })

    it('S11b export of the own CRM with custom fields (CSV and XLSX)', async () => {
      await call('POST', w('/records/contacts'), {
        displayName: 'Экспорт',
        email: 'export@g0.example',
      })
      const file = await api.app.request(`/v1${w('/records/contacts/export?format=csv')}`, {
        headers: { authorization: `Bearer ${owner}` },
      })
      expect(file.status).toBe(200)
      const bytes = new Uint8Array(await file.arrayBuffer())
      expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
      const csv = new TextDecoder().decode(bytes)
      expect(csv).toContain('export@g0.example')
      expect(csv).toContain('Имя')
      const companies = await api.app.request(`/v1${w('/records/companies/export?format=csv')}`, {
        headers: { authorization: `Bearer ${owner}` },
      })
      expect(await companies.text()).toContain('ИНН')
      const xlsx = await api.app.request(`/v1${w('/records/deals/export?format=xlsx')}`, {
        headers: { authorization: `Bearer ${owner}` },
      })
      expect(xlsx.status).toBe(200)
      expect(xlsx.headers.get('content-type')).toContain('spreadsheet')
      const stranger = await register('export-stranger@g0.example')
      const denied = await api.app.request(`/v1${w('/records/contacts/export?format=csv')}`, {
        headers: { authorization: `Bearer ${stranger.accessToken}` },
      })
      expect(denied.status).toBe(404)
    })

    // PGlite has one connection; the workflow lock holds it while the deal is read (see G0 report).
    it.skipIf(!DATABASE_URL)(
      'S12 stage change runs an allowed automation exactly once with an audit trail',
      async () => {
        expect(
          (await call('PUT', w('/automation/settings'), { automationEnabled: true })).status,
        ).toBe(200)
        const pipe = await pipeline('S12')
        const [fresh, offer] = pipe.stages
        const flow = await call('POST', w('/automation/workflows'), {
          name: 'КП',
          enabled: true,
          definition: {
            version: 1,
            trigger: { type: 'stage_changed', stageId: offer?.id },
            conditions: [],
            branches: [],
            elseActions: [{ id: 'a1', type: 'create_task', title: 'Отправить КП' }],
          },
        })
        expect(flow.status).toBeLessThan(300)
        const deal = await call<{ id: string; version: number }>('POST', w('/records/deals'), {
          name: 'Автоматизация',
          pipelineId: pipe.id,
          stageId: fresh?.id,
          ownerId,
        })
        const moved = await call<{ version: number }>(
          'PATCH',
          w(`/records/deals/${deal.body.id}`),
          {
            version: deal.body.version,
            stageId: offer?.id,
          },
        )
        expect(moved.status).toBe(200)
        await call('PATCH', w(`/records/deals/${deal.body.id}`), {
          version: moved.body.version,
          name: 'Автоматизация 2',
        })
        const tasks = await call<{ items: Array<{ title: string }> }>(
          'GET',
          w(`/tasks?entityType=deal&entityId=${deal.body.id}&limit=50`),
        )
        expect(tasks.body.items.filter((t) => t.title === 'Отправить КП')).toHaveLength(1)
        const runs = await call<{ items: unknown[] }>('GET', w('/automation/runs?limit=10'))
        expect(runs.body.items.length).toBeGreaterThan(0)
      },
    )

    // 25 managers move deals at the same moment. Each move fires the workflow under the workspace
    // lock; with a pool of 10 the waiters used to take every connection and the API stopped.
    it.skipIf(!DATABASE_URL)(
      'S12b 25 simultaneous stage changes in one workspace all finish, one task each',
      async () => {
        const pipe = await pipeline('S12b')
        const [fresh, offer] = pipe.stages
        const flow = await call('POST', w('/automation/workflows'), {
          name: 'КП массово',
          enabled: true,
          definition: {
            version: 1,
            trigger: { type: 'stage_changed', stageId: offer?.id },
            conditions: [],
            branches: [],
            elseActions: [{ id: 'a1', type: 'create_task', title: 'КП массово' }],
          },
        })
        expect(flow.status).toBeLessThan(300)
        const deals: Array<{ id: string; version: number }> = []
        for (let i = 0; i < 25; i += 1) {
          const deal = await call<{ id: string; version: number }>('POST', w('/records/deals'), {
            name: `Нагрузка ${i}`,
            pipelineId: pipe.id,
            stageId: fresh?.id,
          })
          deals.push(deal.body)
        }
        const moved = await Promise.all(
          deals.map((deal) =>
            call('PATCH', w(`/records/deals/${deal.id}`), {
              version: deal.version,
              stageId: offer?.id,
            }),
          ),
        )
        expect(moved.map((r) => r.status)).toEqual(deals.map(() => 200))
        let made = 0
        for (const deal of deals) {
          const tasks = await call<{ items: Array<{ title: string }> }>(
            'GET',
            w(`/tasks?entityType=deal&entityId=${deal.id}&limit=50`),
          )
          made += tasks.body.items.filter((t) => t.title === 'КП массово').length
        }
        expect(made).toBe(25)
      },
      60_000,
    )

    it('S13 funnel conversion over AERA own CRM deals', async () => {
      const pipe = await pipeline('S13')
      const [fresh, offer, won, lostStage] = pipe.stages
      // 4 deals: all reach «КП», one wins, one is lost there with a reason, two stay open.
      for (let i = 0; i < 4; i += 1) {
        const deal = await call<{ id: string; version: number }>('POST', w('/records/deals'), {
          name: `Воронка ${i}`,
          amountMinor: 100_000,
          currency: 'RUB',
          pipelineId: pipe.id,
          stageId: fresh?.id,
        })
        const moved = await call<{ version: number }>(
          'PATCH',
          w(`/records/deals/${deal.body.id}`),
          {
            version: deal.body.version,
            stageId: offer?.id,
          },
        )
        if (i === 0)
          await call('PATCH', w(`/records/deals/${deal.body.id}`), {
            version: moved.body.version,
            stageId: won?.id,
          })
        if (i === 1)
          await call('PATCH', w(`/records/deals/${deal.body.id}`), {
            version: moved.body.version,
            stageId: lostStage?.id,
            lostReason: 'Дорого',
          })
      }
      // A deal that skipped «Новая» still counts as having reached it.
      await call('POST', w('/records/deals'), {
        name: 'Воронка сразу КП',
        amountMinor: 50_000,
        currency: 'RUB',
        pipelineId: pipe.id,
        stageId: offer?.id,
      })
      type Funnel = {
        pipelines: Array<{
          name: string
          entered: number
          winRate: number | null
          won: { count: number; amounts: Array<{ amountMinor: number }> }
          lost: { count: number; reasons: Array<{ reason: string; count: number }> }
          stages: Array<{
            name: string
            reached: number | null
            conversionFromPrevious: number | null
            current: { count: number }
          }>
        }>
      }
      const funnel = await call<Funnel>('GET', w(`/records/funnel?pipelineId=${pipe.id}`))
      expect(funnel.status).toBe(200)
      const [s13] = funnel.body.pipelines
      expect(s13).toMatchObject({ name: 'S13', entered: 5, winRate: 0.5 })
      expect(s13?.won).toMatchObject({ count: 1, amounts: [{ amountMinor: 100_000 }] })
      expect(s13?.lost).toMatchObject({ count: 1, reasons: [{ reason: 'Дорого', count: 1 }] })
      expect(s13?.stages.map((stage) => [stage.name, stage.reached, stage.current.count])).toEqual([
        ['Новая', 5, 0],
        ['КП', 5, 3],
        ['Успех', null, 1],
        ['Провал', null, 1],
      ])
      expect(s13?.stages[1]?.conversionFromPrevious).toBe(1)
    })

    it('S14 forecast over own CRM deals with stated limitations', async () => {
      const forecast = await call<Record<string, unknown>>('GET', w('/crm/deal-forecast'))
      expect(forecast.status).toBe(200)
      expect(JSON.stringify(forecast.body)).toMatch(/limitation|quality|confidence|basis/i)
    })

    it('S15 Ask AERA proposes a CRM action, owner confirms, refusal changes nothing', async () => {
      const caps = await call<{ actions?: Array<{ type: string; confirmation: string }> }>(
        'GET',
        w('/ask-aera/capabilities'),
      )
      expect(caps.status).toBe(200)
      expect(caps.body.actions?.map((action) => action.type)).toContain('move_deal')
      expect(caps.body.actions?.every((action) => action.confirmation === 'required')).toBe(true)

      const pipe = await pipeline('S15')
      const [fresh, offer] = pipe.stages
      const deal = await call<{ id: string; version: number }>('POST', w('/records/deals'), {
        name: 'Ask сделка',
        amountMinor: 100_000,
        currency: 'RUB',
        pipelineId: pipe.id,
        stageId: fresh?.id,
      })
      const stageOf = async () =>
        (
          await call<{ stageId: string; amountMinor: number }>(
            'GET',
            w(`/records/deals/${deal.body.id}`),
          )
        ).body

      type Proposal = {
        id: string
        status: string
        summary: { fromStage: string; toStage: string }
      }
      // 1. Ask proposes; nothing changes yet.
      const proposed = await call<Proposal>('POST', w('/ask-aera/crm-actions'), {
        message: 'Перенеси сделку «Ask сделка» на этап КП',
      })
      expect(proposed.status).toBe(201)
      expect(proposed.body).toMatchObject({
        status: 'proposed',
        summary: { fromStage: 'Новая', toStage: 'КП' },
      })
      expect((await stageOf()).stageId).toBe(fresh?.id)

      // 2. Refusal: the deal stays where it was, and a refused proposal cannot be confirmed.
      const refused = await call<Proposal>(
        'POST',
        w(`/ask-aera/crm-actions/${proposed.body.id}/reject`),
        {},
      )
      expect(refused.body.status).toBe('rejected')
      expect((await stageOf()).stageId).toBe(fresh?.id)
      expect(
        (await call('POST', w(`/ask-aera/crm-actions/${proposed.body.id}/confirm`), {})).status,
      ).toBe(409)

      // 3. A new proposal, confirmed: the change runs once, as Ask's change confirmed by the owner.
      const again = await call<Proposal>('POST', w('/ask-aera/crm-actions'), {
        message: 'Перенеси сделку «Ask сделка» на этап КП',
      })
      const confirmed = await call<Proposal>(
        'POST',
        w(`/ask-aera/crm-actions/${again.body.id}/confirm`),
        {},
      )
      expect(confirmed.status).toBe(200)
      expect(confirmed.body.status).toBe('confirmed')
      expect((await stageOf()).stageId).toBe(offer?.id)
      const repeat = await call<Proposal>(
        'POST',
        w(`/ask-aera/crm-actions/${again.body.id}/confirm`),
        {},
      )
      expect(repeat.body.status).toBe('confirmed')
      const audit = await call<{ items: Array<{ origin: string; correlationId: string | null }> }>(
        'GET',
        w(`/records/audit?object=deal&id=${deal.body.id}`),
      )
      expect(audit.body.items.filter((event) => event.correlationId === again.body.id)).toEqual([
        expect.objectContaining({ origin: 'AI' }),
      ])

      // 4. A deal changed after the proposal: the stale proposal fails instead of overwriting.
      const amount = await call<Proposal>('POST', w('/ask-aera/crm-actions'), {
        message: 'Поставь сумму сделки «Ask сделка» 2 500',
      })
      const current = await call<{ version: number }>('GET', w(`/records/deals/${deal.body.id}`))
      await call('PATCH', w(`/records/deals/${deal.body.id}`), {
        version: current.body.version,
        name: 'Ask сделка',
        tags: ['изменена'],
      })
      const stale = await call('POST', w(`/ask-aera/crm-actions/${amount.body.id}/confirm`), {})
      expect(stale.status).toBe(409)
      expect((await stageOf()).amountMinor).toBe(100_000)

      // 5. Questions are not actions.
      expect(
        (await call('POST', w('/ask-aera/crm-actions'), { message: 'Сколько сделок в работе?' }))
          .status,
      ).toBe(400)
    })

    it('S16 AERA 2.0 Free: limits hold on the server once the new list is on sale', async () => {
      const free = await register('free@g0.example')
      const own = await call<WorkspaceSummaryDto>(
        'POST',
        '/workspaces',
        {
          name: 'Free',
          baseCurrency: 'RUB',
          timezone: 'Europe/Moscow',
          expectedBusinessSources: 1,
        },
        free.accessToken,
      )
      const at = (path: string) => `/workspaces/${own.body.id}${path}`
      const seats = async () =>
        (await call<{ seats: { max: number } }>('GET', at('/members'), undefined, free.accessToken))
          .body.seats.max
      type Catalog = {
        version: string
        plans: Array<{ code: string; monthlyMinor: number }>
        free: { seats: number } | null
        packs: Array<{ credits: number }>
      }
      const catalog = async () =>
        (await call<Catalog>('GET', '/billing/catalog', undefined, null)).body
      // Before the owner starts AERA 2.0 nothing changes: the site shows what checkout sells today.
      expect(await seats()).toBe(5)
      expect(await catalog()).toMatchObject({
        version: '2026-10',
        free: null,
        plans: [{ code: 'START', monthlyMinor: 299_000 }, { code: 'BUSINESS' }, { code: 'PRO' }],
      })

      await activateAera2Catalog(
        pg!.db as unknown as AeraDatabase,
        new Date(Date.now() - 60_000).toISOString(),
      )
      expect(await seats()).toBe(2)
      const live = await catalog()
      expect(live).toMatchObject({
        version: '2026-11',
        free: { seats: 2 },
        plans: [{ code: 'START', monthlyMinor: 149_000 }, { code: 'BUSINESS' }, { code: 'PRO' }],
      })
      expect(live.packs.map((pack) => pack.credits)).toEqual([500, 2_000, 5_000])
      const invite = (email: string) =>
        call('POST', at('/members'), { email, role: 'member' }, free.accessToken)
      await register('free-mate@g0.example')
      await register('free-third@g0.example')
      expect((await invite('free-mate@g0.example')).status).toBeLessThan(300)
      const third = await invite('free-third@g0.example')
      expect(third.status).toBe(409)
      expect(third.body).toMatchObject({ error: { code: 'PLAN_LIMIT_SEATS' } })

      const pipe = await call<{ id: string; stages: Array<{ id: string }> }>(
        'POST',
        at('/records/pipelines'),
        { name: 'Free', stages: [{ name: 'Новая', position: 0 }] },
        free.accessToken,
      )
      const deal = (name: string) =>
        call(
          'POST',
          at('/records/deals'),
          { name, pipelineId: pipe.body.id, stageId: pipe.body.stages[0]!.id },
          free.accessToken,
        )
      for (let index = 0; index < 100; index += 1)
        expect((await deal(`Сделка ${index}`)).status).toBe(201)
      const over = await deal('Сто первая')
      expect(over.status).toBe(409)
      expect(over.body).toMatchObject({ error: { code: 'PLAN_LIMIT_OPEN_DEALS' } })
    }, 240_000)
  },
)
