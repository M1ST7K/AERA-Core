import { describe, expect, it } from 'vitest'
import type { AuditEntry } from './audit'
import {
  executeSalesCommand,
  pageSalesRecords,
  readSalesSection,
  rollupForecast,
  SalesCommandError,
  summarizeMoney,
  type CommandCtx,
  type ForecastCommitDocument,
  type ForecastItemDocument,
  type SalesDocument,
  type SalesWriter,
} from './sales-operations'

const NOW = '2026-10-22T12:00:00.000Z'
const PERIOD_START = '2026-10-01T00:00:00.000Z'
const PERIOD_END = '2026-11-01T00:00:00.000Z'

function writer(seed: SalesDocument[] = []): SalesWriter & { rows: Map<string, SalesDocument> } {
  const rows = new Map(seed.map((row) => [row.id, clone(row)]))
  return {
    rows,
    async get(id) {
      const row = rows.get(id)
      return row ? clone(row) : null
    },
    async insert(record) {
      if (rows.has(record.id)) throw new Error('SALES_EXISTS')
      rows.set(record.id, clone(record))
    },
    async replace(record) {
      if (!rows.has(record.id)) throw new Error('SALES_MISSING')
      rows.set(record.id, clone(record))
    },
    async query(query) {
      return pageSalesRecords([...rows.values()], query)
    },
  }
}

function ctx(
  permissions: CommandCtx['permissions'],
  seed: SalesDocument[] = [],
): CommandCtx & { audits: AuditEntry[]; writer: ReturnType<typeof writer> } {
  const audits: AuditEntry[] = []
  const sales = writer(seed)
  return {
    writer: sales,
    audits,
    actorId: 'user_1',
    now: NOW,
    origin: 'user',
    permissions,
    audit: async (entry) => {
      audits.push({ ...entry, workspaceId: 'ws_1' })
    },
  }
}

const owner = ['sales.read', 'sales.write', 'sales.send', 'sales.manage'] as const
const member = ['sales.read', 'sales.write', 'sales.send'] as const

describe('sales money and forecast', () => {
  it('keeps an unknown amount null and refuses a blended total', () => {
    const unknown = forecastItem({ amountMinor: null, currency: 'EUR' })
    const summary = summarizeMoney([unknown])
    expect(summary.valueMinor).toBeNull()
    expect(summary.reason).toBe('incomplete_amounts')
    expect(summary.unknownCount).toBe(1)
  })

  it('does not add categories or manual commits into one total', () => {
    const pipeline = forecastItem({ amountMinor: 100, currency: 'EUR', category: 'pipeline' })
    const closed = forecastItem({
      id: 'closed',
      amountMinor: 40,
      currency: 'EUR',
      category: 'closed',
    })
    const commit = forecastCommit({ id: 'commit', amountMinor: 25, currency: 'EUR' })
    const rollup = rollupForecast([pipeline, closed], [commit])
    expect(rollup.blendedTotal).toBeNull()
    expect(rollup.categories['pipeline']?.valueMinor).toBe(100)
    expect(rollup.categories['closed']?.valueMinor).toBe(40)
    expect(rollup.categories['commit']?.valueMinor).toBeNull()
    expect(rollup.manualCommits[0]?.amountMinor).toBe(25)
  })

  it('rejects billing subjects and a blended forecast write', async () => {
    const sales = ctx(owner)
    await expect(
      executeSalesCommand(sales, {
        action: 'save_forecast_item',
        origin: 'user',
        subjectType: 'aera_subscription',
        subjectId: 'sub_1',
        stage: 'invoice',
        category: 'commit',
        amountMinor: 10,
        currency: 'EUR',
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
      }),
    ).rejects.toMatchObject({ code: 'BILLING_MIX_FORBIDDEN' })
    await expect(
      executeSalesCommand(sales, {
        action: 'save_forecast_item',
        origin: 'user',
        subjectType: 'deal',
        subjectId: 'deal_1',
        stage: 'proposal',
        category: 'pipeline',
        amountMinor: 10,
        currency: 'EUR',
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
        total: 10,
      }),
    ).rejects.toMatchObject({ code: 'BLENDED_TOTAL_FORBIDDEN' })
  })
})

describe('sales mutations', () => {
  it('rejects an AI origin before any write', async () => {
    const sales = ctx(owner)
    await expect(
      executeSalesCommand(sales, { action: 'log_call', origin: 'AI', confirm: true }),
    ).rejects.toBeInstanceOf(SalesCommandError)
    expect(sales.writer.rows.size).toBe(0)
    expect(sales.audits).toHaveLength(0)
  })

  it('queues a message and does not mark it sent without acceptance', async () => {
    const sales = ctx(member)
    const mailbox = await executeSalesCommand(sales, {
      action: 'save_mailbox',
      origin: 'user',
      scope: 'personal',
      name: 'Личная',
      address: 'owner@example.com',
    })
    const queued = await executeSalesCommand(sales, {
      action: 'queue_message',
      origin: 'user',
      mailboxId: mailbox.body.record?.id,
      to: 'buyer@example.com',
      subject: 'Hello',
      body: 'Hi {{name}}',
      variables: { name: 'Ada' },
    })
    expect(queued.body.sent).toBe(false)
    expect(queued.body.record?.status).toBe('draft')
    const preview = await executeSalesCommand(sales, {
      action: 'preview_message',
      origin: 'user',
      body: 'Hi {{name}}',
      variables: {},
    })
    expect(preview.body.sent).toBe(false)
    expect(preview.body.preview?.unresolved).toEqual(['name'])
    expect(preview.body.code).toBe('PREVIEW')
    const blocked = await executeSalesCommand(sales, {
      action: 'begin_send',
      origin: 'user',
      confirm: true,
      messageId: queued.body.record?.id,
      transportConfigured: false,
    })
    expect(blocked.body.sent).toBe(false)
    expect(blocked.body.record?.status).toBe('queued')
    expect(blocked.body.code).toBe('transport_unavailable')
    expect(blocked.body.dispatch).toBeNull()
  })

  it('does not bypass an exclusion and requires confirmation to send', async () => {
    const sales = ctx(owner)
    const mailbox = await executeSalesCommand(sales, {
      action: 'save_mailbox',
      origin: 'user',
      scope: 'personal',
      name: 'Личная',
      address: 'owner@example.com',
    })
    await executeSalesCommand(sales, {
      action: 'save_exclusion',
      origin: 'user',
      address: 'buyer@example.com',
      reason: 'opt out',
    })
    const queued = await executeSalesCommand(sales, {
      action: 'queue_message',
      origin: 'user',
      mailboxId: mailbox.body.record?.id,
      to: 'buyer@example.com',
      subject: 'Hello',
      body: 'Hi',
    })
    expect(queued.body.record?.status).toBe('failed')
    expect(queued.body.code).toBe('excluded')
    await expect(
      executeSalesCommand(sales, {
        action: 'begin_send',
        origin: 'user',
        confirm: false,
        messageId: queued.body.record?.id,
        transportConfigured: true,
      }),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' })
  })

  it('stores a score only from rule evidence and keeps a missing field null', async () => {
    const sales = ctx(owner)
    const rule = await executeSalesCommand(sales, {
      action: 'save_score_rule',
      origin: 'user',
      target: 'deal',
      name: 'Budget named',
      points: 10,
      whenField: 'budget',
      whenEquals: 'known',
      uncertainty: 'rule matches one field',
    })
    const missing = await executeSalesCommand(sales, {
      action: 'apply_score',
      origin: 'user',
      confirm: true,
      ruleId: rule.body.record?.id,
      subjectType: 'deal',
      subjectId: 'deal_1',
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    })
    expect(missing.body.record?.amountMinor).toBeNull()
    expect(missing.body.record?.kind === 'score' && missing.body.record.availability).toBe(
      'unavailable',
    )
    await expect(
      executeSalesCommand(sales, {
        action: 'apply_score',
        origin: 'user',
        confirm: true,
        aiText: 'probably 80',
        ruleId: rule.body.record?.id,
        subjectType: 'deal',
        subjectId: 'deal_1',
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
      }),
    ).rejects.toMatchObject({ code: 'AI_SCORE_NOT_EVIDENCE' })
  })

  it('enrolls without sending and queues a step instead', async () => {
    const sales = ctx(owner)
    const mailbox = await executeSalesCommand(sales, {
      action: 'save_mailbox',
      origin: 'user',
      scope: 'personal',
      name: 'Личная',
      address: 'owner@example.com',
    })
    const sequence = await executeSalesCommand(sales, {
      action: 'save_sequence',
      origin: 'user',
      name: 'Follow up',
      unenrollOnReply: true,
      unenrollOnMeeting: true,
      steps: [{ stepKind: 'email', delayMinutes: 0, body: 'Hello {{name}}' }],
    })
    const preview = await executeSalesCommand(sales, {
      action: 'preview_sequence',
      origin: 'user',
      sequenceId: sequence.body.record?.id,
      variables: { name: 'Ada' },
    })
    expect(preview.body.sent).toBe(false)
    expect(preview.body.preview?.text).toContain('Hello Ada')
    const enrolled = await executeSalesCommand(sales, {
      action: 'enroll_sequence',
      origin: 'user',
      confirm: true,
      sequenceId: sequence.body.record?.id,
      subjectType: 'deal',
      subjectId: 'deal_9',
      mailboxId: mailbox.body.record?.id,
    })
    expect(enrolled.body.sent).toBe(false)
    const ran = await executeSalesCommand(sales, {
      action: 'run_due_steps',
      origin: 'user',
      confirm: true,
    })
    expect(ran.body.sent).toBe(false)
    const messages = [...sales.writer.rows.values()].filter((row) => row.kind === 'message')
    expect(messages).toHaveLength(1)
    expect(messages[0]?.status).toBe('queued')
    expect(messages[0]?.kind === 'message' && messages[0].acceptanceId).toBeNull()
  })

  it('audits a playbook field write and a manual forecast commit', async () => {
    const sales = ctx(owner)
    const playbook = await executeSalesCommand(sales, {
      action: 'save_playbook',
      origin: 'user',
      name: 'Discovery',
      steps: [{ id: 'step_budget', label: 'Budget', fieldKey: 'budget' }],
    })
    const written = await executeSalesCommand(sales, {
      action: 'run_playbook_step',
      origin: 'user',
      confirm: true,
      playbookId: playbook.body.record?.id,
      stepId: 'step_budget',
      subjectType: 'deal',
      subjectId: 'deal_1',
      value: 'known',
    })
    expect(written.body.auditEventId).toBeTruthy()
    expect(written.body.record?.kind === 'field_value' && written.body.record.value).toBe('known')
    const scored = await executeSalesCommand(sales, {
      action: 'apply_score',
      origin: 'user',
      confirm: true,
      ruleId: (
        await executeSalesCommand(sales, {
          action: 'save_score_rule',
          origin: 'user',
          target: 'deal',
          name: 'Budget named',
          points: 10,
          whenField: 'budget',
          whenEquals: 'known',
          uncertainty: 'one field',
        })
      ).body.record?.id,
      subjectType: 'deal',
      subjectId: 'deal_1',
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    })
    expect(scored.body.record?.amountMinor).toBe(10)
    await executeSalesCommand(sales, {
      action: 'save_forecast_item',
      origin: 'user',
      subjectType: 'deal',
      subjectId: 'deal_1',
      stage: 'proposal',
      category: 'pipeline',
      amountMinor: null,
      currency: 'EUR',
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    })
    const committed = await executeSalesCommand(sales, {
      action: 'commit_forecast',
      origin: 'user',
      confirm: true,
      currency: 'EUR',
      amountMinor: 500,
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      note: 'manager commit',
    })
    expect(committed.body.applied).toBe(true)
    expect(committed.body.sent).toBe(false)
    const section = await readSalesSection(
      sales.writer,
      {
        section: 'forecast',
        kind: null,
        cursor: null,
        q: null,
        status: null,
        ownerId: null,
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
        limit: 20,
      },
      NOW,
    )
    expect(section.forecast?.categories['pipeline']?.valueMinor).toBeNull()
    expect(section.forecast?.categories['pipeline']?.reason).toBe('incomplete_amounts')
    expect(section.forecast?.manualCommits).toHaveLength(1)
    expect(section.forecast?.blendedTotal).toBeNull()
  })

  it('logs a call only from an explicit command and keeps a meeting inside AERA', async () => {
    const sales = ctx(member)
    await expect(
      executeSalesCommand(sales, {
        action: 'log_call',
        origin: 'user',
        confirm: false,
        direction: 'outbound',
        outcome: 'answered',
        durationSeconds: 30,
        subjectType: 'deal',
        subjectId: 'deal_1',
        occurredAt: NOW,
      }),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' })
    const call = await executeSalesCommand(sales, {
      action: 'log_call',
      origin: 'user',
      confirm: true,
      direction: 'outbound',
      outcome: 'answered',
      durationSeconds: 30,
      subjectType: 'deal',
      subjectId: 'deal_1',
      occurredAt: NOW,
    })
    expect(call.body.record?.kind === 'call' && call.body.record.source).toBe('user')
    expect(call.body.record && 'recording' in call.body.record).toBe(false)
    const meeting = await executeSalesCommand(sales, {
      action: 'save_meeting',
      origin: 'user',
      kind: 'one_to_one',
      title: 'Intro',
      startsAt: '2026-10-23T09:00:00.000Z',
      endsAt: '2026-10-23T09:30:00.000Z',
      reminderMinutes: 15,
      participantUserIds: ['user_2'],
      subjectType: 'deal',
      subjectId: 'deal_1',
    })
    expect(meeting.body.record?.status).toBe('scheduled')
    expect(meeting.body.record?.kind === 'meeting' && meeting.body.record.reminderStatus).toBe(
      'scheduled',
    )
  })
})

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function forecastItem(
  patch: Partial<ForecastItemDocument> & { id?: string },
): ForecastItemDocument {
  return {
    id: patch.id ?? 'forecast_item',
    kind: 'forecast_item',
    status: patch.status ?? 'active',
    ownerId: 'user_1',
    subjectType: 'deal',
    subjectId: 'deal_1',
    currency: patch.currency === undefined ? null : patch.currency,
    amountMinor: patch.amountMinor === undefined ? null : patch.amountMinor,
    periodStart: PERIOD_START,
    periodEnd: PERIOD_END,
    searchText: 'forecast',
    createdAt: NOW,
    updatedAt: NOW,
    stage: patch.stage ?? null,
    category: patch.category ?? 'pipeline',
    coverage: patch.coverage ?? null,
  }
}

function forecastCommit(
  patch: Partial<ForecastCommitDocument> & { id?: string },
): ForecastCommitDocument {
  return {
    id: patch.id ?? 'forecast_commit',
    kind: 'forecast_commit',
    status: 'committed',
    ownerId: 'user_1',
    subjectType: null,
    subjectId: null,
    currency: patch.currency === undefined ? null : patch.currency,
    amountMinor: patch.amountMinor === undefined ? null : patch.amountMinor,
    periodStart: PERIOD_START,
    periodEnd: PERIOD_END,
    searchText: 'commit',
    createdAt: NOW,
    updatedAt: NOW,
    note: patch.note ?? null,
    itemIds: patch.itemIds ?? [],
    category: 'commit',
  }
}
