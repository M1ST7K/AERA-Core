import { OPEN_OUTCOME_STATES } from './entities'
import type { RequiredFieldRule } from './mapping'
import type { CanonicalRecord, FunnelStageTransition } from './records'

/**
 * AI Revenue R04: open deals that sat in one stage for N days. «Activity» is a stage change the
 * provider reported or AERA observed. A sync rewrite of the same deal (`updatedAt`) is NOT
 * activity: an integration touching a field must not reset the clock.
 */

export const STALE_DEAL_DAYS = { min: 1, max: 365, default: 14 } as const
export const STALE_DEAL_RULE_LIMIT = 200
export const STALE_DEAL_KEY_FIELD_LIMIT = 20

export type StaleDealRule = {
  pipelineId: string
  /** null = every stage of the pipeline without its own rule. */
  stageId: string | null
  /** null = never flag (a paused or waiting stage). */
  days: number | null
}

export type StaleDealPolicy = {
  version: 1
  /** null = no signal unless a pipeline or stage rule sets one. */
  defaultDays: number | null
  rules: StaleDealRule[]
  /** Native deal fields the owner treats as key, on top of the source's required fields. */
  keyFields: string[]
  /**
   * Who gets the alert in Telegram/MAX: AERA user ids the owner chose (the head of sales), never
   * every linked member. Empty = nobody, the list stays in the cabinet only.
   */
  recipients: string[]
  /** Local hours in the workspace time zone when nothing is sent; null = no quiet hours. */
  quietHours: { startHour: number; endHour: number } | null
}

export const STALE_DEAL_RECIPIENT_LIMIT = 20

export const DEFAULT_STALE_DEAL_POLICY: StaleDealPolicy = {
  version: 1,
  defaultDays: STALE_DEAL_DAYS.default,
  rules: [],
  keyFields: [],
  recipients: [],
  quietHours: { startHour: 21, endHour: 9 },
}

export type StaleDealPolicyError =
  'defaultDays' | 'rules' | 'keyFields' | 'recipients' | 'quietHours'

const ID = /^[A-Za-z0-9_.:-]{1,120}$/
const FIELD = /^[A-Za-z0-9_.[\]-]{1,120}$/

const days = (value: unknown): value is number | null =>
  value === null ||
  (typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= STALE_DEAL_DAYS.min &&
    value <= STALE_DEAL_DAYS.max)

export function parseStaleDealPolicy(
  value: unknown,
): { policy: StaleDealPolicy } | { error: StaleDealPolicyError } {
  const body =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  if (!body) return { error: 'defaultDays' }
  const defaultDays =
    body['defaultDays'] === undefined ? STALE_DEAL_DAYS.default : body['defaultDays']
  if (!days(defaultDays)) return { error: 'defaultDays' }
  const rawRules = body['rules'] ?? []
  if (!Array.isArray(rawRules) || rawRules.length > STALE_DEAL_RULE_LIMIT) return { error: 'rules' }
  const rules: StaleDealRule[] = []
  const seen = new Set<string>()
  for (const raw of rawRules) {
    const rule = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
    if (!rule || typeof rule['pipelineId'] !== 'string' || !ID.test(rule['pipelineId']))
      return { error: 'rules' }
    const stageId = rule['stageId'] ?? null
    if (stageId !== null && (typeof stageId !== 'string' || !ID.test(stageId)))
      return { error: 'rules' }
    if (!days(rule['days'])) return { error: 'rules' }
    const key = `${rule['pipelineId']}\u0000${stageId ?? ''}`
    if (seen.has(key)) return { error: 'rules' }
    seen.add(key)
    rules.push({ pipelineId: rule['pipelineId'], stageId, days: rule['days'] })
  }
  const rawFields = body['keyFields'] ?? []
  if (!Array.isArray(rawFields) || rawFields.length > STALE_DEAL_KEY_FIELD_LIMIT)
    return { error: 'keyFields' }
  if (rawFields.some((field) => typeof field !== 'string' || !FIELD.test(field)))
    return { error: 'keyFields' }
  const rawRecipients = body['recipients'] ?? []
  if (!Array.isArray(rawRecipients) || rawRecipients.length > STALE_DEAL_RECIPIENT_LIMIT)
    return { error: 'recipients' }
  if (rawRecipients.some((id) => typeof id !== 'string' || !ID.test(id)))
    return { error: 'recipients' }
  const rawQuiet = body['quietHours'] === undefined ? DEFAULT_QUIET : body['quietHours']
  let quietHours: StaleDealPolicy['quietHours'] = null
  if (rawQuiet !== null) {
    const quiet =
      rawQuiet && typeof rawQuiet === 'object' ? (rawQuiet as Record<string, unknown>) : null
    const hour = (value: unknown): value is number =>
      typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23
    if (
      !quiet ||
      !hour(quiet['startHour']) ||
      !hour(quiet['endHour']) ||
      quiet['startHour'] === quiet['endHour']
    )
      return { error: 'quietHours' }
    quietHours = { startHour: quiet['startHour'], endHour: quiet['endHour'] }
  }
  return {
    policy: {
      version: 1,
      defaultDays,
      rules,
      keyFields: [...new Set(rawFields as string[])],
      recipients: [...new Set(rawRecipients as string[])],
      quietHours,
    },
  }
}

const DEFAULT_QUIET = { startHour: 21, endHour: 9 }

/** True inside the quiet window; the window may cross midnight (21 → 9). */
export function inQuietHours(quiet: StaleDealPolicy['quietHours'], localHour: number): boolean {
  if (!quiet) return false
  return quiet.startHour < quiet.endHour
    ? localHour >= quiet.startHour && localHour < quiet.endHour
    : localHour >= quiet.startHour || localHour < quiet.endHour
}

/** Threshold for one stage: the stage rule, else the pipeline rule, else the default. */
export function staleDealThreshold(
  policy: StaleDealPolicy,
  pipelineId: string,
  stageId: string,
): number | null {
  const stage = policy.rules.find(
    (rule) => rule.pipelineId === pipelineId && rule.stageId === stageId,
  )
  if (stage) return stage.days
  const pipeline = policy.rules.find(
    (rule) => rule.pipelineId === pipelineId && rule.stageId === null,
  )
  if (pipeline) return pipeline.days
  return policy.defaultDays
}

/**
 * When the deal entered its current stage. `provider`: the source reported the transition.
 * `observed`: AERA first saw it in this stage, so the real entry may be earlier (the idle time is
 * a lower bound). `created`: no stage history; the deal's creation time is used.
 */
export type StageEntryEvidence = 'provider' | 'observed' | 'created'

export function currentStageEntry(
  record: CanonicalRecord,
): { at: string; evidence: StageEntryEvidence } | null {
  const stage = record.attributes.funnelStage
  if (!stage) return null
  const history: FunnelStageTransition[] = [...(record.attributes.stageHistory ?? [])]
    .filter((item) => Number.isFinite(Date.parse(item.observedAt)))
    .sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt))
  const same = (item: { pipelineId: string; stageId: string }) =>
    item.pipelineId === stage.pipelineId && item.stageId === stage.stageId
  let entry: FunnelStageTransition | null = null
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const item = history[index]
    if (!item || !same(item)) break
    entry = item
  }
  if (entry) return { at: entry.observedAt, evidence: entry.evidence }
  if (Number.isFinite(Date.parse(stage.observedAt)))
    return { at: stage.observedAt, evidence: 'observed' }
  return Number.isFinite(Date.parse(record.occurredAt))
    ? { at: record.occurredAt, evidence: 'created' }
    : null
}

export type StaleDeal = {
  recordId: string
  connectionId: string
  /** Provider deal reference, for the deep link in the source. */
  source: { providerEntityType: string; providerEntityId: string }
  label: string | null
  pipelineId: string
  stageId: string
  pipelineName: string | null
  stageName: string | null
  stageEnteredAt: string
  evidence: StageEntryEvidence
  idleDays: number
  thresholdDays: number
  ownerId: string | null
  /** The deal's expected value in minor units of `currency`; null when unknown, never 0. */
  expectedValueMinor: number | null
  currency: string | null
  missingFields: string[]
}

export type StaleDealScan = {
  deals: StaleDeal[]
  /** Open deals that could not be checked: no current stage from the source. */
  withoutStage: number
  /** Open deals in a stage the policy never flags. */
  exempt: number
}

const DAY = 86_400_000

export function findStaleDeals(input: {
  records: readonly CanonicalRecord[]
  policy: StaleDealPolicy
  /** Required native fields per connection, from its mapping profile. */
  requiredFields: (connectionId: string) => readonly RequiredFieldRule[]
  now: Date
}): StaleDealScan {
  const deals: StaleDeal[] = []
  let withoutStage = 0
  let exempt = 0
  for (const record of input.records) {
    if (record.deleted || record.canonicalType !== 'opportunity') continue
    // Closed, lost or unknown-state deals are never stale; a deal is only stale while it is open.
    if (!record.state || !OPEN_OUTCOME_STATES.includes(record.state)) continue
    const stage = record.attributes.funnelStage
    const entry = currentStageEntry(record)
    if (!stage || !entry) {
      withoutStage += 1
      continue
    }
    const threshold = staleDealThreshold(input.policy, stage.pipelineId, stage.stageId)
    if (threshold === null) {
      exempt += 1
      continue
    }
    const idle = Math.floor((input.now.getTime() - Date.parse(entry.at)) / DAY)
    if (!Number.isFinite(idle) || idle < threshold) continue
    const required = input
      .requiredFields(record.connectionId)
      .filter(
        (rule) =>
          rule.canonicalType === 'opportunity' &&
          rule.providerEntityType === record.source.providerEntityType,
      )
      .flatMap((rule) => rule.fields)
    const present = new Set(record.presentFields)
    const missingFields = [...new Set([...required, ...input.policy.keyFields])].filter(
      (field) => !present.has(field),
    )
    const expected = record.attributes.expectedValue
    deals.push({
      recordId: record.id,
      connectionId: record.connectionId,
      source: { ...record.source },
      label: record.attributes.displayLabel ?? null,
      pipelineId: stage.pipelineId,
      stageId: stage.stageId,
      pipelineName: stage.pipelineName ?? null,
      stageName: stage.stageName ?? null,
      stageEnteredAt: entry.at,
      evidence: entry.evidence,
      idleDays: idle,
      thresholdDays: threshold,
      ownerId: record.relations.staff?.providerEntityId ?? null,
      expectedValueMinor: expected ? expected.amountMinor : null,
      currency: expected ? expected.currency : null,
      missingFields,
    })
  }
  deals.sort(
    (a, b) =>
      b.idleDays - b.thresholdDays - (a.idleDays - a.thresholdDays) ||
      a.recordId.localeCompare(b.recordId),
  )
  return { deals, withoutStage, exempt }
}
