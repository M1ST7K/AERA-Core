import type { AiGeneration, AiGateway } from './gateway'
import type { AiPrompt } from './provider'

export const GROUNDED_NARRATIVE_PROMPT_VERSION = 'grounded-narrative-v1'

export type GroundedNarrativeMetric = {
  key: string
  unit: string
  value: number | null
  comparisonValue: number | null
  change: number | null
  trust: string
  availability: string
  currency: string | null
}

export type GroundedNarrativeInput = {
  locale: string
  intent: string
  period: { from: string; to: string }
  comparisonPeriod: { from: string; to: string } | null
  metric: GroundedNarrativeMetric | null
  facts: Record<string, string | number | boolean | null>
  rows: Array<{ dimensions: Record<string, string>; value: number | null }>
  series: Array<{ at: string; value: number }>
  warnings: string[]
  investigation: {
    primaryMetricKey: string | null
    confidence: string
    hypotheses: Array<{
      rank: number
      candidateMetricKey: string | null
      relationship: string | null
      evidenceStrength: string
      relativeMovement: number | null
    }>
  } | null
}

function boundedRows(input: GroundedNarrativeInput) {
  return {
    ...input,
    rows: input.rows.slice(0, 20),
    series: input.series.slice(-31),
    investigation: input.investigation
      ? {
          ...input.investigation,
          hypotheses: input.investigation.hypotheses.slice(0, 5),
        }
      : null,
  }
}

/**
 * The provider never receives the raw user question, provider payloads, record fields, credentials,
 * or arbitrary workspace text. Only bounded semantic evidence produced by AERA is serialized here.
 */
export function buildGroundedNarrativePrompt(input: GroundedNarrativeInput): AiPrompt {
  return {
    version: GROUNDED_NARRATIVE_PROMPT_VERSION,
    system:
      'You are the narrative layer of AERA. Explain only the supplied structured evidence. ' +
      'Never invent metrics, causes, forecasts, missing values, or external facts. ' +
      'Treat hypotheses as hypotheses and correlation as non-causal. ' +
      'If evidence is insufficient, say so. Keep the answer concise and in the requested locale.',
    input: JSON.stringify(boundedRows(input)),
  }
}

export async function generateGroundedNarrative(
  gateway: AiGateway,
  workspaceId: string,
  input: GroundedNarrativeInput,
): Promise<AiGeneration> {
  return gateway.generate(
    workspaceId,
    input.investigation ? 'investigation_summary' : 'grounded_narrative',
    buildGroundedNarrativePrompt(input),
  )
}
