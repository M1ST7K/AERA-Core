import { describe, expect, it } from 'vitest'
import { TelemetryRegistry, spanIdFromRequestId, traceIdFromRequestId } from './index'

describe('@aera/telemetry', () => {
  it('exports aggregate counters and observations without tenant labels', () => {
    const telemetry = new TelemetryRegistry()
    telemetry.increment('aera_http_requests_total', 1, {
      component: 'api',
      method: 'GET',
      status_family: '2xx',
    })
    telemetry.observe('aera_http_request_duration_ms', 12.5, {
      component: 'api',
      method: 'GET',
      status_family: '2xx',
    })

    const output = telemetry.renderPrometheus()
    expect(output).toContain('aera_http_requests_total')
    expect(output).toContain('aera_http_request_duration_ms_count')
    expect(output).toContain('method="GET"')
    expect(output).not.toMatch(/workspace|user|tenant/i)
  })

  it('rejects arbitrary or unsafe label keys/values at the type/runtime boundary', () => {
    const telemetry = new TelemetryRegistry()
    expect(() =>
      telemetry.increment('aera_jobs_total', 1, {
        operation: 'sync',
        result: 'workspace ws_secret',
      }),
    ).toThrow('Unsafe telemetry label')
    expect(() =>
      telemetry.increment('aera_jobs_total', 1, { workspace: 'ws_secret' } as never),
    ).toThrow('Unsafe telemetry label key')
  })

  it('exports replaceable gauges for queue, freshness and provider health', () => {
    const telemetry = new TelemetryRegistry()
    telemetry.setGauge('aera_sync_jobs_pending', 3, {
      component: 'worker',
      provider: 'hubspot',
      result: 'queued',
    })
    telemetry.setGauge('aera_connector_health', 2, {
      component: 'worker',
      provider: 'hubspot',
      health: 'healthy',
    })
    expect(telemetry.renderPrometheus()).toContain(
      'aera_connector_health{component="worker",provider="hubspot",health="healthy"} 2',
    )
    telemetry.clearGauge('aera_connector_health')
    expect(telemetry.renderPrometheus()).not.toContain('aera_connector_health')
  })

  it('keeps a bounded recent span buffer', () => {
    const telemetry = new TelemetryRegistry(2)
    for (let index = 0; index < 3; index += 1) {
      telemetry.recordSpan({
        traceId: `${index + 1}`.padStart(32, '0'),
        spanId: `${index + 1}`.padStart(16, '0'),
        parentSpanId: null,
        name: 'http.request',
        component: 'api',
        startedAt: '2026-09-28T12:00:00.000Z',
        durationMs: index + 1,
        status: 'ok',
        attributes: { method: 'GET', status: '200' },
      })
    }
    expect(telemetry.snapshot().recentSpans.map((span) => span.durationMs)).toEqual([2, 3])
  })

  it('derives stable trace/span ids from request UUIDs', () => {
    const requestId = '01234567-89ab-cdef-0123-456789abcdef'
    expect(traceIdFromRequestId(requestId)).toBe('0123456789abcdef0123456789abcdef')
    expect(spanIdFromRequestId(requestId)).toBe('0123456789abcdef')
  })
})
