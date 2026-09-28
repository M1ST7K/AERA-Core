export const TELEMETRY_LABEL_KEYS = [
  'component',
  'method',
  'status_family',
  'operation',
  'result',
  'provider',
  'health',
] as const
export type TelemetryLabelKey = (typeof TELEMETRY_LABEL_KEYS)[number]
export type TelemetryLabels = Partial<Record<TelemetryLabelKey, string>>

export type TelemetrySpan = {
  traceId: string
  spanId: string
  parentSpanId: string | null
  name: string
  component: 'api' | 'worker'
  startedAt: string
  durationMs: number
  status: 'ok' | 'error'
  attributes: Partial<Record<'method' | 'status' | 'operation', string>>
}

export type TelemetrySnapshot = {
  counters: Array<{ name: string; labels: TelemetryLabels; value: number }>
  gauges: Array<{ name: string; labels: TelemetryLabels; value: number }>
  observations: Array<{
    name: string
    labels: TelemetryLabels
    count: number
    sum: number
    max: number
  }>
  recentSpans: TelemetrySpan[]
}

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/
const LABEL_VALUE = /^[a-zA-Z0-9_.:/-]{1,64}$/

function assertMetricName(name: string): void {
  if (!METRIC_NAME.test(name)) throw new Error(`Invalid telemetry metric name: ${name}`)
}

function normalizeLabels(labels: TelemetryLabels = {}): TelemetryLabels {
  for (const key of Object.keys(labels))
    if (!(TELEMETRY_LABEL_KEYS as readonly string[]).includes(key))
      throw new Error(`Unsafe telemetry label key: ${key}`)
  const out: TelemetryLabels = {}
  for (const key of TELEMETRY_LABEL_KEYS) {
    const value = labels[key]
    if (value === undefined) continue
    if (!LABEL_VALUE.test(value)) throw new Error(`Unsafe telemetry label: ${key}`)
    out[key] = value
  }
  return out
}

function keyFor(name: string, labels: TelemetryLabels): string {
  return `${name}|${TELEMETRY_LABEL_KEYS.map((key) => `${key}=${labels[key] ?? ''}`).join('|')}`
}

function escapePrometheus(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"')
}

function renderLabels(labels: TelemetryLabels): string {
  const entries = TELEMETRY_LABEL_KEYS.flatMap((key) => {
    const value = labels[key]
    return value === undefined ? [] : [[key, value] as const]
  })
  return entries.length === 0
    ? ''
    : `{${entries.map(([key, value]) => `${key}="${escapePrometheus(value)}"`).join(',')}}`
}

export class TelemetryRegistry {
  private readonly counters = new Map<
    string,
    { name: string; labels: TelemetryLabels; value: number }
  >()
  private readonly gauges = new Map<
    string,
    { name: string; labels: TelemetryLabels; value: number }
  >()
  private readonly observations = new Map<
    string,
    { name: string; labels: TelemetryLabels; count: number; sum: number; max: number }
  >()
  private readonly spans: TelemetrySpan[] = []

  constructor(private readonly maxSpans = 500) {}

  increment(name: string, amount = 1, labels: TelemetryLabels = {}): void {
    assertMetricName(name)
    if (!Number.isFinite(amount) || amount < 0) throw new Error('Counter increment must be >= 0')
    const normalized = normalizeLabels(labels)
    const key = keyFor(name, normalized)
    const current = this.counters.get(key)
    this.counters.set(key, {
      name,
      labels: normalized,
      value: (current?.value ?? 0) + amount,
    })
  }

  setGauge(name: string, value: number, labels: TelemetryLabels = {}): void {
    assertMetricName(name)
    if (!Number.isFinite(value) || value < 0) throw new Error('Gauge value must be >= 0')
    const normalized = normalizeLabels(labels)
    this.gauges.set(keyFor(name, normalized), { name, labels: normalized, value })
  }

  clearGauge(name: string): void {
    assertMetricName(name)
    for (const [key, metric] of this.gauges) if (metric.name === name) this.gauges.delete(key)
  }

  observe(name: string, value: number, labels: TelemetryLabels = {}): void {
    assertMetricName(name)
    if (!Number.isFinite(value) || value < 0) throw new Error('Observation must be >= 0')
    const normalized = normalizeLabels(labels)
    const key = keyFor(name, normalized)
    const current = this.observations.get(key)
    this.observations.set(key, {
      name,
      labels: normalized,
      count: (current?.count ?? 0) + 1,
      sum: (current?.sum ?? 0) + value,
      max: Math.max(current?.max ?? 0, value),
    })
  }

  recordSpan(span: TelemetrySpan): void {
    if (!/^[a-f0-9]{16,32}$/.test(span.traceId)) throw new Error('Invalid trace id')
    if (!/^[a-f0-9]{16}$/.test(span.spanId)) throw new Error('Invalid span id')
    if (span.parentSpanId !== null && !/^[a-f0-9]{16}$/.test(span.parentSpanId))
      throw new Error('Invalid parent span id')
    if (!Number.isFinite(span.durationMs) || span.durationMs < 0)
      throw new Error('Invalid span duration')
    this.spans.push(structuredClone(span))
    if (this.spans.length > this.maxSpans) this.spans.splice(0, this.spans.length - this.maxSpans)
  }

  snapshot(): TelemetrySnapshot {
    return {
      counters: [...this.counters.values()].map((value) => structuredClone(value)),
      gauges: [...this.gauges.values()].map((value) => structuredClone(value)),
      observations: [...this.observations.values()].map((value) => structuredClone(value)),
      recentSpans: this.spans.map((span) => structuredClone(span)),
    }
  }

  renderPrometheus(): string {
    const lines: string[] = []
    for (const metric of [...this.counters.values()].sort((a, b) =>
      keyFor(a.name, a.labels).localeCompare(keyFor(b.name, b.labels)),
    )) {
      lines.push(`# TYPE ${metric.name} counter`)
      lines.push(`${metric.name}${renderLabels(metric.labels)} ${metric.value}`)
    }
    for (const metric of [...this.gauges.values()].sort((a, b) =>
      keyFor(a.name, a.labels).localeCompare(keyFor(b.name, b.labels)),
    )) {
      lines.push(`# TYPE ${metric.name} gauge`)
      lines.push(`${metric.name}${renderLabels(metric.labels)} ${metric.value}`)
    }
    for (const metric of [...this.observations.values()].sort((a, b) =>
      keyFor(a.name, a.labels).localeCompare(keyFor(b.name, b.labels)),
    )) {
      lines.push(`# TYPE ${metric.name} summary`)
      const labels = renderLabels(metric.labels)
      lines.push(`${metric.name}_count${labels} ${metric.count}`)
      lines.push(`${metric.name}_sum${labels} ${metric.sum}`)
      lines.push(`${metric.name}_max${labels} ${metric.max}`)
    }
    return lines.length === 0 ? '# AERA telemetry: no samples\n' : `${lines.join('\n')}\n`
  }
}

export function traceIdFromRequestId(requestId: string): string {
  const hex = requestId.replaceAll('-', '').toLowerCase()
  return /^[a-f0-9]{32}$/.test(hex) ? hex : '00000000000000000000000000000000'
}

export function spanIdFromRequestId(requestId: string): string {
  return traceIdFromRequestId(requestId).slice(-16)
}
