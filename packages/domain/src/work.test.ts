import { describe, expect, it } from 'vitest'
import { emptyWorkState, nextLocalMidnight, WorkEngine, WorkError, taskAnalytics } from './work'

const ctx = {
  now: '2026-10-22T12:00:00.000Z',
  id: (() => {
    let n = 0
    return () => `id_${(n += 1)}`
  })(),
}

function engine() {
  return new WorkEngine(emptyWorkState(), ctx)
}

const confirmed = { acknowledged: true, consequence: 'Delete the selected task' }

describe('durable native import outbox', () => {
  it('never marks an unprojected CRM import successful and resumes after restart', () => {
    const work = engine()
    const result = work.importRows({
      format: 'csv', fileName: 'people.csv', entityType: 'contact',
      mode: 'entity', actorId: 'user_1', nativeProjection: true,
      rows: [
        { name: 'Ada', email: 'ada@example.com' },
        { name: 'Grace', email: 'grace@example.com' },
      ],
    })
    expect(result.job.status).toBe('partial')
    expect(work.pendingNativeImportProjections()).toHaveLength(2)
    const first = result.created[0]!
    work.completeNativeImportProjection(result.job.id, first.id, 'cnt_ada')
    expect(work.getImport(result.job.id)?.status).toBe('partial')
    // New process, same durable WorkState: only the unfinished projection survives.
    const recovered = new WorkEngine(work.snapshot(), ctx)
    expect(recovered.pendingNativeImportProjections(50, result.job.id).map((x) => x.record.id))
      .toEqual([result.created[1]!.id])
    recovered.completeNativeImportProjection(result.job.id, result.created[1]!.id, 'cnt_grace')
    expect(recovered.getImport(result.job.id)?.status).toBe('succeeded')
    const version = recovered.snapshot().records[0]!.version
    recovered.completeNativeImportProjection(result.job.id, first.id, 'cnt_ada')
    expect(recovered.snapshot().records[0]?.version).toBe(version)
  })

  it('reports terminal native validation errors but preserves successful peer records', () => {
    const work = engine()
    const result = work.importRows({
      format: 'csv', fileName: 'people.csv', entityType: 'contact',
      mode: 'entity', actorId: 'user_1', nativeProjection: true,
      rows: [
        { name: 'Ada', email: 'ada@example.com' },
        { name: 'Grace', email: 'grace@example.com' },
      ],
    })
    work.rejectNativeImportProjection(result.job.id, result.created[0]!.id, 'NATIVE_VALIDATION_FAILED')
    work.completeNativeImportProjection(result.job.id, result.created[1]!.id, 'cnt_grace')
    expect(work.pendingNativeImportProjections()).toEqual([])
    expect(work.getImport(result.job.id)?.status).toBe('partial')
    expect(work.getImport(result.job.id)?.issues.map((x) => x.code))
      .toEqual(['NATIVE_VALIDATION_FAILED'])
  })

  it('does not require native projection when no CRM adapter is configured', () => {
    const work = engine()
    const result = work.importRows({
      format: 'csv', fileName: 'people.csv', entityType: 'contact',
      mode: 'entity', actorId: 'user_1',
      rows: [{ name: 'Ada', email: 'ada@example.com' }],
    })
    expect(result.job.status).toBe('succeeded')
    expect(work.pendingNativeImportProjections()).toEqual([])
  })
})

describe('work system of record', () => {
  it('refuses a destructive bulk action without confirmation and stores nothing', () => {
    const book = engine()
    book.createTask({ title: 'Call' }, 'user_1')
    expect(() =>
      book.applyBulk(
        {
          entityType: 'task',
          action: 'delete',
          scope: { mode: 'ids', ids: ['id_1'] },
          payload: {},
        },
        'user_1',
      ),
    ).toThrow(WorkError)
    expect(book.snapshot().tasks).toHaveLength(1)
    expect(book.audits).toHaveLength(1)
  })

  it('counts stored tasks, including real zeros', () => {
    const stats = taskAnalytics([], ctx.now)
    expect(stats.total).toBe(0)
    expect(stats.byStatus.open).toBe(0)
    expect(stats.availability).toBe('DERIVED')
    expect(stats.reason).toBeNull()
  })

  it('keeps rich note text and rejects html', () => {
    const book = engine()
    const note = book.createNote(
      {
        body: '**Keep** this',
        format: 'rich',
        associations: [{ entityType: 'contact', entityId: 'contact_1' }],
      },
      'user_1',
    )
    expect(note.note.format).toBe('rich')
    expect(note.note.body).toBe('**Keep** this')
    expect(() =>
      book.createNote(
        {
          body: '<b>no</b>',
          format: 'rich',
          associations: [{ entityType: 'contact', entityId: 'contact_1' }],
        },
        'user_1',
      ),
    ).toThrow(WorkError)
  })

  it('detects an exact email duplicate and will not merge without confirmation', () => {
    const book = engine()
    book.importRows({
      format: 'csv',
      fileName: 'people.csv',
      entityType: 'contact',
      mode: 'entity',
      actorId: 'user_1',
      rows: [
        { name: 'Ada', email: 'ada@example.com' },
        { name: 'Ada 2', email: 'ada@example.com' },
      ],
    })
    const job = book.snapshot().imports[0]
    expect(job?.acceptedRows).toBe(1)
    expect(job?.rejectedRows).toBe(1)
    expect(job?.status).toBe('partial')
    expect(job?.issues[0]?.code).toBe('DUPLICATE')
    const suggestion = book.snapshot().duplicates[0]
    expect(suggestion?.deterministic).toBe(true)
    expect(() =>
      book.mergeDuplicate(
        suggestion!.id,
        { survivorId: suggestion!.survivorId, duplicateId: suggestion!.duplicateId },
        'user_1',
      ),
    ).toThrow(WorkError)
    expect(
      book.snapshot().records.filter((record) => record.email === 'ada@example.com'),
    ).toHaveLength(2)
  })

  it('merges only the confirmed deterministic pair and writes history', () => {
    const book = engine()
    book.importRows({
      format: 'csv',
      fileName: 'people.csv',
      entityType: 'contact',
      mode: 'entity',
      actorId: 'user_1',
      rows: [
        { name: 'Ada', email: 'ada@example.com' },
        { name: 'Ada 2', email: 'ada@example.com' },
      ],
    })
    const suggestion = book.snapshot().duplicates[0]!
    book.mergeDuplicate(
      suggestion.id,
      {
        survivorId: suggestion.survivorId,
        duplicateId: suggestion.duplicateId,
        confirmation: confirmed,
      },
      'user_1',
    )
    expect(
      book.snapshot().records.filter((record) => record.email === 'ada@example.com'),
    ).toHaveLength(1)
    expect(book.snapshot().duplicateEvents[0]?.action).toBe('merged')
  })

  it('stores a catalog row and a combined contact plus deal', () => {
    const book = engine()
    const catalog = book.importRows({
      format: 'csv',
      fileName: 'catalog.csv',
      entityType: 'catalog',
      mode: 'entity',
      actorId: 'user_1',
      rows: [{ sku: 'SKU-1', name: 'Desk', price: '10.50', currency: 'USD' }],
    })
    expect(catalog.job.acceptedRows).toBe(1)
    expect(book.snapshot().records[0]?.fields.amountMinor).toBe('1050')
    book.importRows({
      format: 'csv',
      fileName: 'both.csv',
      entityType: 'deal',
      mode: 'contact_and_deal',
      actorId: 'user_1',
      rows: [{ name: 'Bea', email: 'bea@example.com', title: 'Pilot' }],
    })
    expect(
      book
        .snapshot()
        .records.some((record) => record.entityType === 'deal' && record.fields.title === 'Pilot'),
    ).toBe(true)
    expect(book.snapshot().links.some((link) => link.toType === 'contact')).toBe(true)
  })
})

describe('task analytics calendar', () => {
  const task = (id: string, dueAt: string) => ({
    id,
    title: id,
    body: null,
    type: 'todo' as const,
    status: 'open' as const,
    dueAt,
    reminderMinutes: null,
    ownerId: null,
    origin: 'user' as const,
    version: 1,
    createdAt: '2026-10-22T00:00:00.000Z',
    updatedAt: '2026-10-22T00:00:00.000Z',
    createdBy: 'u',
  })

  it('counts "today" in the workspace calendar, not in UTC', () => {
    // 15:00 in Moscow; 22:30 UTC is already the next day there, 20:00 UTC is still today.
    const now = '2026-10-22T12:00:00.000Z'
    const tasks = [
      task('evening', '2026-10-22T20:00:00.000Z'),
      task('night', '2026-10-22T22:30:00.000Z'),
    ]
    expect(taskAnalytics(tasks, now, 'Europe/Moscow').byDue).toMatchObject({ today: 1, later: 1 })
    expect(taskAnalytics(tasks, now, 'UTC').byDue).toMatchObject({ today: 2, later: 0 })
  })

  it('finds the next local midnight across a daylight-saving change', () => {
    expect(nextLocalMidnight('2026-10-24T12:00:00.000Z', 'Europe/Berlin')).toBe(
      '2026-10-24T22:00:00.000Z',
    )
    expect(nextLocalMidnight('2026-10-25T12:00:00.000Z', 'Europe/Berlin')).toBe(
      '2026-10-25T23:00:00.000Z',
    )
  })
})
