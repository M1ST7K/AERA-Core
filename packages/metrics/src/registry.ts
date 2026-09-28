import type { MetricUnit } from '@aera/domain'
import { METRIC_KEYS, type MetricKey } from './analyze'

export const ANALYTICS_DIMENSIONS = ['acquisition_channel'] as const
export type AnalyticsDimension = (typeof ANALYTICS_DIMENSIONS)[number]

export type MetricCategory = 'traffic' | 'pipeline' | 'revenue' | 'customer' | 'attribution'

export type MetricAggregation = 'count' | 'sum' | 'ratio' | 'average' | 'snapshot'

export type MetricDefinition = {
  key: MetricKey
  displayName: string
  description: string
  category: MetricCategory
  unit: MetricUnit
  currencyBehavior: 'none' | 'workspace_base'
  aggregation: MetricAggregation
  formula: string
  sourceRequirements: string[]
  allowedDimensions: AnalyticsDimension[]
  timeGrains: Array<'period' | 'day'>
  nullBehavior: 'unavailable'
  freshness: 'source_driven'
  crossSource: boolean
  version: number
  owner: 'aera'
}

type DefinitionInput = Omit<
  MetricDefinition,
  'currencyBehavior' | 'nullBehavior' | 'freshness' | 'version' | 'owner'
> &
  Partial<
    Pick<MetricDefinition, 'currencyBehavior' | 'nullBehavior' | 'freshness' | 'version' | 'owner'>
  >

const definition = (input: DefinitionInput): MetricDefinition => ({
  ...input,
  currencyBehavior: input.unit === 'money' ? 'workspace_base' : 'none',
  nullBehavior: 'unavailable',
  freshness: 'source_driven',
  version: 1,
  owner: 'aera',
})

const CHANNEL: AnalyticsDimension[] = ['acquisition_channel']
const PERIOD: Array<'period'> = ['period']
const PERIOD_DAY: Array<'period' | 'day'> = ['period', 'day']

const DEFINITIONS: MetricDefinition[] = [
  definition({
    key: 'sessions',
    displayName: 'Sessions',
    description: 'Observed web sessions in the selected period.',
    category: 'traffic',
    unit: 'count',
    aggregation: 'count',
    formula: 'count(web_session)',
    sourceRequirements: ['webSessions'],
    allowedDimensions: CHANNEL,
    timeGrains: PERIOD,
    crossSource: false,
  }),
  definition({
    key: 'new_intents',
    displayName: 'New intents',
    description: 'New leads plus outcome records that have no linked lead.',
    category: 'pipeline',
    unit: 'count',
    aggregation: 'count',
    formula: 'leads + outcomes_without_linked_lead',
    sourceRequirements: ['leads|outcomes'],
    allowedDimensions: CHANNEL,
    timeGrains: PERIOD,
    crossSource: true,
  }),
  definition({
    key: 'leads',
    displayName: 'Leads',
    description: 'Canonical lead records observed in the selected period.',
    category: 'pipeline',
    unit: 'count',
    aggregation: 'count',
    formula: 'count(lead)',
    sourceRequirements: ['leads'],
    allowedDimensions: [],
    timeGrains: PERIOD,
    crossSource: false,
  }),
  definition({
    key: 'qualified_leads',
    displayName: 'Qualified leads',
    description: 'Leads whose normalized state is qualified, committed, or completed.',
    category: 'pipeline',
    unit: 'count',
    aggregation: 'count',
    formula: 'count(lead where state in qualified|committed|completed)',
    sourceRequirements: ['leads', 'status_mapping'],
    allowedDimensions: [],
    timeGrains: PERIOD,
    crossSource: false,
  }),
  definition({
    key: 'committed_outcomes',
    displayName: 'Committed outcomes',
    description: 'Canonical outcomes in committed, completed, or refunded state.',
    category: 'pipeline',
    unit: 'count',
    aggregation: 'count',
    formula: 'count(outcome where state in committed|completed|refunded)',
    sourceRequirements: ['outcomes'],
    allowedDimensions: CHANNEL,
    timeGrains: PERIOD,
    crossSource: false,
  }),
  definition({
    key: 'completed_outcomes',
    displayName: 'Completed outcomes',
    description: 'Canonical outcomes in completed state.',
    category: 'pipeline',
    unit: 'count',
    aggregation: 'count',
    formula: 'count(outcome where state = completed)',
    sourceRequirements: ['outcomes'],
    allowedDimensions: CHANNEL,
    timeGrains: PERIOD,
    crossSource: false,
  }),
  definition({
    key: 'cancelled_outcomes',
    displayName: 'Cancelled outcomes',
    description: 'Canonical outcomes in cancelled state.',
    category: 'pipeline',
    unit: 'count',
    aggregation: 'count',
    formula: 'count(outcome where state = cancelled)',
    sourceRequirements: ['outcomes'],
    allowedDimensions: [],
    timeGrains: PERIOD,
    crossSource: false,
  }),
  definition({
    key: 'lost_outcomes',
    displayName: 'Lost outcomes',
    description: 'Canonical outcomes in lost state.',
    category: 'pipeline',
    unit: 'count',
    aggregation: 'count',
    formula: 'count(outcome where state = lost)',
    sourceRequirements: ['outcomes'],
    allowedDimensions: [],
    timeGrains: PERIOD,
    crossSource: false,
  }),
  definition({
    key: 'verified_paid_revenue',
    displayName: 'Verified paid revenue',
    description: 'Confirmed incoming payments from the authoritative paid-revenue source.',
    category: 'revenue',
    unit: 'money',
    aggregation: 'sum',
    formula: 'sum(confirmed incoming authoritative payments)',
    sourceRequirements: ['payments', 'verifiedRevenue', 'authority_policy'],
    allowedDimensions: CHANNEL,
    timeGrains: PERIOD_DAY,
    crossSource: true,
  }),
  definition({
    key: 'refunded_revenue',
    displayName: 'Refunded revenue',
    description: 'Confirmed refunds from the authoritative paid-revenue source.',
    category: 'revenue',
    unit: 'money',
    aggregation: 'sum',
    formula: 'sum(confirmed authoritative refunds)',
    sourceRequirements: ['payments', 'verifiedRevenue', 'authority_policy'],
    allowedDimensions: [],
    timeGrains: PERIOD_DAY,
    crossSource: true,
  }),
  definition({
    key: 'net_verified_revenue',
    displayName: 'Net verified revenue',
    description: 'Verified paid revenue less verified refunds.',
    category: 'revenue',
    unit: 'money',
    aggregation: 'sum',
    formula: 'verified_paid_revenue - refunded_revenue',
    sourceRequirements: ['payments', 'verifiedRevenue', 'authority_policy'],
    allowedDimensions: [],
    timeGrains: PERIOD_DAY,
    crossSource: true,
  }),
  definition({
    key: 'expected_revenue',
    displayName: 'Expected revenue',
    description: 'Expected value of open canonical outcomes from the authoritative value source.',
    category: 'revenue',
    unit: 'money',
    aggregation: 'sum',
    formula: 'sum(expected_value of open outcomes)',
    sourceRequirements: ['expectedValue', 'authority_policy'],
    allowedDimensions: [],
    timeGrains: PERIOD,
    crossSource: true,
  }),
  definition({
    key: 'committed_revenue',
    displayName: 'Committed revenue',
    description:
      'Expected value of committed or completed outcomes not yet represented by payment.',
    category: 'revenue',
    unit: 'money',
    aggregation: 'sum',
    formula: 'sum(expected_value where committed|completed and no payment)',
    sourceRequirements: ['outcomes', 'expectedValue', 'payments'],
    allowedDimensions: [],
    timeGrains: PERIOD,
    crossSource: true,
  }),
  definition({
    key: 'attributed_verified_revenue',
    displayName: 'Attributed verified revenue',
    description: 'Verified paid revenue linked to an acquisition touchpoint.',
    category: 'attribution',
    unit: 'money',
    aggregation: 'sum',
    formula: 'sum(verified payments with attributed outcome)',
    sourceRequirements: ['payments', 'webSessions', 'identity_links'],
    allowedDimensions: CHANNEL,
    timeGrains: PERIOD,
    crossSource: true,
  }),
  definition({
    key: 'repeat_customer_rate',
    displayName: 'Repeat customer rate',
    description: 'Share of active customers with at least two completed outcomes.',
    category: 'customer',
    unit: 'ratio',
    aggregation: 'ratio',
    formula: 'repeat active customers / active customers',
    sourceRequirements: ['customers', 'outcomes', 'identity_links'],
    allowedDimensions: [],
    timeGrains: PERIOD,
    crossSource: true,
  }),
  definition({
    key: 'customers',
    displayName: 'Customers',
    description: 'Canonical customer snapshot at the end of the selected period.',
    category: 'customer',
    unit: 'count',
    aggregation: 'snapshot',
    formula: 'count(customer existing at period end)',
    sourceRequirements: ['customers'],
    allowedDimensions: [],
    timeGrains: PERIOD,
    crossSource: false,
  }),
  definition({
    key: 'avg_verified_revenue_per_completed',
    displayName: 'Average verified revenue per completed outcome',
    description: 'Verified paid revenue divided by completed outcomes.',
    category: 'revenue',
    unit: 'money',
    aggregation: 'average',
    formula: 'verified_paid_revenue / completed_outcomes',
    sourceRequirements: ['payments', 'outcomes'],
    allowedDimensions: CHANNEL,
    timeGrains: PERIOD,
    crossSource: true,
  }),
  definition({
    key: 'lead_to_committed_rate',
    displayName: 'Lead-to-committed rate',
    description: 'Committed outcomes divided by new intents.',
    category: 'pipeline',
    unit: 'ratio',
    aggregation: 'ratio',
    formula: 'committed_outcomes / new_intents',
    sourceRequirements: ['leads|outcomes', 'outcomes'],
    allowedDimensions: [],
    timeGrains: PERIOD,
    crossSource: true,
  }),
  definition({
    key: 'committed_to_completed_rate',
    displayName: 'Committed-to-completed rate',
    description: 'Completed outcomes divided by committed outcomes.',
    category: 'pipeline',
    unit: 'ratio',
    aggregation: 'ratio',
    formula: 'completed_outcomes / committed_outcomes',
    sourceRequirements: ['outcomes'],
    allowedDimensions: [],
    timeGrains: PERIOD,
    crossSource: false,
  }),
  definition({
    key: 'lead_to_completed_rate',
    displayName: 'Lead-to-completed rate',
    description: 'Completed outcomes divided by new intents.',
    category: 'pipeline',
    unit: 'ratio',
    aggregation: 'ratio',
    formula: 'completed_outcomes / new_intents',
    sourceRequirements: ['leads|outcomes', 'outcomes'],
    allowedDimensions: CHANNEL,
    timeGrains: PERIOD,
    crossSource: true,
  }),
  definition({
    key: 'cancellation_rate',
    displayName: 'Cancellation rate',
    description: 'Cancelled outcomes divided by all outcomes in the selected period.',
    category: 'pipeline',
    unit: 'ratio',
    aggregation: 'ratio',
    formula: 'cancelled_outcomes / outcomes',
    sourceRequirements: ['outcomes'],
    allowedDimensions: [],
    timeGrains: PERIOD,
    crossSource: false,
  }),
  definition({
    key: 'outcome_attribution_coverage',
    displayName: 'Outcome attribution coverage',
    description: 'Share of completed outcomes linked to an acquisition touchpoint.',
    category: 'attribution',
    unit: 'ratio',
    aggregation: 'ratio',
    formula: 'attributed completed outcomes / completed outcomes',
    sourceRequirements: ['outcomes', 'webSessions', 'identity_links'],
    allowedDimensions: [],
    timeGrains: PERIOD,
    crossSource: true,
  }),
  definition({
    key: 'revenue_attribution_coverage',
    displayName: 'Revenue attribution coverage',
    description: 'Share of verified paid revenue linked to an acquisition touchpoint.',
    category: 'attribution',
    unit: 'ratio',
    aggregation: 'ratio',
    formula: 'attributed_verified_revenue / verified_paid_revenue',
    sourceRequirements: ['payments', 'webSessions', 'identity_links'],
    allowedDimensions: [],
    timeGrains: PERIOD,
    crossSource: true,
  }),
]

if (
  DEFINITIONS.length !== METRIC_KEYS.length ||
  new Set(DEFINITIONS.map((item) => item.key)).size !== METRIC_KEYS.length
)
  throw new Error('Metric registry must define every canonical metric exactly once')

const BY_KEY = new Map(DEFINITIONS.map((item) => [item.key, item]))

export function metricDefinitions(): readonly MetricDefinition[] {
  return DEFINITIONS
}

export function metricDefinition(key: string): MetricDefinition | undefined {
  return BY_KEY.get(key as MetricKey)
}
