import { createRestConnector, type RestTransport } from '@aera/connector-rest'
import { rawDeduplicationKey, type ConnectorContext } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import { compilePreset } from './compile'
import { presetById } from './index'

const NOW = new Date('2026-11-20T12:00:00Z')
const ctx: ConnectorContext = {
  workspaceId: 'ws',
  connectionId: 'conn',
  credentials: { token: 'tbank-tok-1' },
  config: {},
  historyFrom: '2026-08-22T12:00:00.000Z',
  now: () => NOW,
  logger: { info() {}, warn() {}, error() {} },
}

type Operation = {
  operationId: string
  operationDate: string
  typeOfOperation: string
  accountAmount: number
}

/** A T-Business statement that returns operations dated on or after `from`. */
function bank(book: Operation[]) {
  const froms: string[] = []
  const transport: RestTransport = async (request) => {
    const from = request.url.searchParams.get('from') ?? ''
    froms.push(from)
    const operations = book.filter((op) => op.operationDate >= from)
    return { status: 200, headers: {}, body: { operations }, bytes: 0, durationMs: 1 }
  }
  return { froms, transport }
}

describe('T-Business statement incremental sync', () => {
  const { config } = compilePreset(presetById('tbank')!, {
    accountNumber: '40702810110000000001',
    token: 'tbank-tok-1',
    currency: 'RUB',
  })

  it('picks up a credit posted late with an earlier date; unchanged re-reads are dedupe duplicates', async () => {
    const book: Operation[] = [
      {
        operationId: 'op-1',
        operationDate: '2026-11-18T10:00:00Z',
        typeOfOperation: 'Credit',
        accountAmount: 100,
      },
    ]
    const { froms, transport } = bank(book)
    const connector = createRestConnector({ config, transport, now: () => NOW })
    const first = await connector.runIncrementalSync(ctx, null)
    expect(first.events.map((e) => e.providerEntityId)).toEqual(['op-1'])

    // The bank posts a credit dated two days before the newest one already read.
    book.push({
      operationId: 'op-0',
      operationDate: '2026-11-16T09:00:00Z',
      typeOfOperation: 'Credit',
      accountAmount: 50,
    })
    const second = await connector.runIncrementalSync(ctx, first.nextCursor)
    // The statement has no change time (only operationDate), so there is no watermark: every
    // incremental sync re-reads the whole entitlement window. That is what catches late credits.
    expect(froms[1]).toBe(ctx.historyFrom)
    expect(second.events.map((e) => e.providerEntityId).sort()).toEqual(['op-0', 'op-1'])

    // op-1 comes back unchanged: same raw dedupe key, so ingestion stores and counts it once.
    const again = second.events.find((e) => e.providerEntityId === 'op-1')!
    expect(rawDeduplicationKey('conn', again)).toBe(rawDeduplicationKey('conn', first.events[0]!))
    const late = second.events.find((e) => e.providerEntityId === 'op-0')!
    expect(rawDeduplicationKey('conn', late)).not.toBe(rawDeduplicationKey('conn', again))
  })
})
