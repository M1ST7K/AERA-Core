import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_EGRESS_POLICY, type RestTransport } from '@aera/connector-rest'
import type { WorkspaceRepository } from '@aera/ingestion'
import { airtableProbeTransport } from './airtable-probe-gate'

const request = (url: string) => ({
  url: new URL(url),
  policy: DEFAULT_EGRESS_POLICY,
  headers: { authorization: 'Bearer test-only' },
  timeoutMs: 15_000,
})

describe('Airtable OAuth probes use the same distributed base budget as the worker', () => {
  it('gates record probes by physical base across distinct tables', async () => {
    const bases: string[] = []
    const repo: Pick<WorkspaceRepository, 'withAirtableRequestGate'> = {
      withAirtableRequestGate: async (baseId, send) => {
        bases.push(baseId)
        return send()
      },
    }
    const upstream: RestTransport = vi.fn(async () => ({
      status: 200,
      headers: {},
      body: { records: [] },
      durationMs: 1,
      bytes: 14,
    }))
    const transport = airtableProbeTransport(repo, upstream)
    await transport(request('https://api.airtable.com/v0/app11111111111111/tbl11111111111111'))
    await transport(
      request('https://api.airtable.com/v0/app11111111111111/tbl22222222222222?limit=1'),
    )
    await transport(request('https://api.airtable.com/v0/app22222222222222/tbl22222222222222'))
    expect(bases).toEqual(['app11111111111111', 'app11111111111111', 'app22222222222222'])
    expect(upstream).toHaveBeenCalledTimes(3)
  })

  it('preserves raw transport TypeError before REST classification without exposing it', async () => {
    const original = new TypeError('sensitive upstream transport material')
    const seen: unknown[] = []
    const repo: Pick<WorkspaceRepository, 'withAirtableRequestGate'> = {
      withAirtableRequestGate: async (_baseId, send) => send(),
    }
    const upstream: RestTransport = async () => {
      throw original
    }
    const url = request('https://api.airtable.com/v0/app11111111111111/tbl11111111111111')
    const observed = airtableProbeTransport(repo, upstream, (error) => {
      seen.push(error)
    })
    await expect(observed(url)).rejects.toBe(original)
    expect(seen).toEqual([original])
    // A diagnostics outage cannot swallow, replace, or retry the provider error.
    const brokenObserver = airtableProbeTransport(repo, upstream, () => {
      throw new Error('diagnostic unavailable')
    })
    await expect(brokenObserver(url)).rejects.toBe(original)
  })

  it('never gates metadata, foreign origins, invalid paths, or insecure requests', async () => {
    const bases: string[] = []
    const repo: Pick<WorkspaceRepository, 'withAirtableRequestGate'> = {
      withAirtableRequestGate: async (baseId, send) => {
        bases.push(baseId)
        return send()
      },
    }
    const upstream: RestTransport = vi.fn(async () => ({
      status: 429,
      headers: {},
      body: null,
      durationMs: 1,
      bytes: 0,
    }))
    const transport = airtableProbeTransport(repo, upstream)
    for (const url of [
      'https://api.airtable.com/v0/meta/bases',
      'https://api.airtable.com/v0/app11111111111111',
      'https://api.airtable.com.evil.example/v0/app11111111111111/tbl11111111111111',
      'http://api.airtable.com/v0/app11111111111111/tbl11111111111111',
      'https://example.com/v0/app11111111111111/tbl11111111111111',
    ]) {
      expect((await transport(request(url))).status).toBe(429)
    }
    expect(bases).toEqual([])
    expect(upstream).toHaveBeenCalledTimes(5)
  })
})
