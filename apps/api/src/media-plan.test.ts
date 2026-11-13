import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { matchPlanRows, monthStart, parsePlanNumber } from './media-plan'
import { encodeTable, parseXlsx } from './work-bytes'

describe('media plan parsing', () => {
  it('reads Russian and plain number formats and treats a dash as unknown', () => {
    expect(parsePlanNumber('1 234 567,89 ₽')).toBe(1234567.89)
    expect(parsePlanNumber('1,234,567.5')).toBe(1234567.5)
    expect(parsePlanNumber('—')).toBeNull()
    expect(() => parsePlanNumber('много')).toThrow()
  })

  it('reports unknown, duplicate and malformed rows instead of guessing', () => {
    const result = matchPlanRows(
      {
        headers: ['Канал', 'Выручка, ₽', 'Заявки', 'Расходы на рекламу, ₽'],
        rows: [
          ['yandex / cpc', '100 000', '40', '30 000'],
          ['YANDEX / CPC', '1', '1', '1'],
          ['vk / cpc', 'abc', '', ''],
          ['tiktok', '5', '', ''],
          ['Итого', '1', '', ''],
        ],
      },
      ['yandex / cpc', 'vk / cpc'],
    )
    expect(result.rows).toEqual([
      { channel: 'yandex / cpc', revenueMinor: 10_000_000, leads: 40, spendMinor: 3_000_000 },
    ])
    expect(result.unmatched.map((u) => u.reason)).toEqual([
      'DUPLICATE',
      'BAD_NUMBER',
      'UNKNOWN_CHANNEL',
    ])
  })

  it('starts the month in the workspace time zone', () => {
    expect(monthStart('2026-11', 'Europe/Moscow').toISOString()).toBe('2026-10-31T21:00:00.000Z')
    expect(monthStart('2026-11', 'UTC').toISOString()).toBe('2026-11-01T00:00:00.000Z')
  })
})

describe('media plan API', () => {
  let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
  let owner: string
  const base = `/v1/workspaces/${DEMO_WORKSPACE_ID}/media-plan`
  const period = new Date().toISOString().slice(0, 7)
  beforeAll(async () => {
    ctx = await bootstrapDemoApi()
    const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    owner = ((await res.json()) as AuthSessionDto).accessToken
  })
  const auth = () => ({ authorization: `Bearer ${owner}`, 'content-type': 'application/json' })

  it('builds the template from the current slice, imports it back and compares plan with fact', async () => {
    const template = await ctx.app.request(`${base}/template?period=${period}`, { headers: auth() })
    expect(template.status).toBe(200)
    const table = parseXlsx(new Uint8Array(await template.arrayBuffer()))
    expect(table.headers).toEqual(['Канал', 'Выручка, ₽', 'Заявки', 'Расходы на рекламу, ₽'])
    const channels = table.rows.map((r) => r[0]!)
    expect(channels.length).toBeGreaterThan(0)
    const filled = channels.map((ch) => [ch, '100000', '10', '20000'])
    filled.push(['Неизвестный канал', '1', '1', '1'])
    const file = encodeTable('xlsx', table.headers, filled)
    const dry = await ctx.app.request(`${base}/import`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({
        period,
        file: Buffer.from(file.bytes).toString('base64'),
        dryRun: true,
      }),
    })
    const preview = (await dry.json()) as {
      saved: boolean
      rows: unknown[]
      unmatched: { channel: string }[]
    }
    expect(preview.saved).toBe(false)
    expect(preview.rows).toHaveLength(channels.length)
    expect(preview.unmatched.map((u) => u.channel)).toEqual(['Неизвестный канал'])
    const saved = await ctx.app.request(`${base}/import`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ period, file: Buffer.from(file.bytes).toString('base64') }),
    })
    expect(((await saved.json()) as { saved: boolean }).saved).toBe(channels.length > 0)
    const report = (await (
      await ctx.app.request(`${base}/report?period=${period}`, { headers: auth() })
    ).json()) as {
      hasPlan: boolean
      lines: { channel: string; planned: boolean; metrics: { revenue: { plan: number | null } } }[]
      unmatched: unknown[]
    }
    if (channels.length > 0) {
      expect(report.hasPlan).toBe(true)
      expect(report.lines.find((l) => l.channel === channels[0])?.metrics.revenue.plan).toBe(
        10_000_000,
      )
      expect(report.unmatched).toHaveLength(1)
    }
  })
})
