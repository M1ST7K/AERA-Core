export type CloudRuFoundationModelsConfig = {
  apiKey: string
  fastModel: string
  qualityModel: string
}

export type AskAeraModelTier = 'fast' | 'quality'

type ModelsResponse = { data?: Array<{ id?: string }> }
type ChatResponse = { choices?: Array<{ message?: { content?: string } }> }

const API_BASE = 'https://foundation-models.api.cloud.ru/v1'
/**
 * First production version: GigaChat-3-Pro serves every Ask AERA call. GigaChat3-10B-A1.8B is the
 * planned cheap router/fast path and is enabled only through AERA_LLM_FAST_MODEL after the
 * provider benchmark. GigaChat-2-Max is not used.
 */
export const DEFAULT_QUALITY_MODEL = 'GigaChat/GigaChat-3-Pro'
export const DEFAULT_FAST_MODEL = DEFAULT_QUALITY_MODEL
export const PLANNED_FAST_ROUTER_MODEL = 'ai-sage/GigaChat3-10B-A1.8B'

export function cloudRuFoundationModelsConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): CloudRuFoundationModelsConfig | undefined {
  const apiKey = env['CLOUDRU_API_KEY']?.trim()
  if (!apiKey) return undefined
  return {
    apiKey,
    fastModel: env['AERA_LLM_FAST_MODEL']?.trim() || DEFAULT_FAST_MODEL,
    qualityModel: env['AERA_LLM_QUALITY_MODEL']?.trim() || DEFAULT_QUALITY_MODEL,
  }
}

export async function listCloudRuModels(config: CloudRuFoundationModelsConfig): Promise<string[]> {
  const response = await fetch(`${API_BASE}/models`, {
    headers: { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`Cloud.ru models request failed with HTTP ${response.status}`)
  const body = (await response.json()) as ModelsResponse
  return (body.data ?? []).flatMap((model) => (model.id ? [model.id] : []))
}

export async function improveWithCloudRu(input: {
  question: string
  factualAnswer: string
  locale: 'ru' | 'en'
  tier: AskAeraModelTier
  config: CloudRuFoundationModelsConfig
  boundFacts?: string
}): Promise<string> {
  const language = input.locale === 'ru' ? 'Russian' : 'English'
  const model = input.tier === 'quality' ? input.config.qualityModel : input.config.fastModel
  const facts = input.boundFacts?.trim()
    ? `\n\nVerified metric facts (do not recalculate):\n${input.boundFacts.trim()}`
    : ''
  const response = await fetch(`${API_BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${input.config.apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      model,
      max_tokens: input.tier === 'quality' ? 900 : 450,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: `You are AERA, a concise business intelligence assistant. Answer in ${language}. Use ONLY the supplied verified business answer and verified metric facts as factual authority. Never invent metrics, dates, causes, sources, forecasts or recommendations unsupported by them. Never recompute, convert, round, sum, subtract or invent money or other numeric metrics. Copy every number and its meaning exactly as given. If a metric is unavailable, say so; do not estimate. Explain clearly and return plain text without markdown.`,
        },
        {
          role: 'user',
          content: `User question:\n${input.question}\n\nVerified factual answer:\n${input.factualAnswer}${facts}`,
        },
      ],
    }),
    signal: AbortSignal.timeout(input.tier === 'quality' ? 30_000 : 20_000),
  })
  if (!response.ok) throw new Error(`Cloud.ru completion failed with HTTP ${response.status}`)
  const body = (await response.json()) as ChatResponse
  const answer = body.choices?.[0]?.message?.content?.trim()
  if (!answer) throw new Error('Cloud.ru completion response is empty')
  return answer
}

export type AskAeraHistoryTurn = { role: 'user' | 'assistant'; text: string }

/**
 * Free-form question. Context is the caller's current login session only, so every new login
 * starts a clean conversation and token spend stays proportional to the question.
 */
export async function answerOpenWithCloudRu(input: {
  question: string
  facts: string
  history: readonly AskAeraHistoryTurn[]
  locale: 'ru' | 'en'
  config: CloudRuFoundationModelsConfig
}): Promise<string> {
  const language = input.locale === 'ru' ? 'Russian' : 'English'
  const response = await fetch(`${API_BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${input.config.apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      model: input.config.qualityModel,
      max_tokens: 700,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: `You are AERA, a concise business intelligence assistant for one company. Answer in ${language}. Use ONLY the verified company facts below as factual authority. Never invent metrics, dates, causes, sources, forecasts or numbers that are not in the facts. Never recompute, convert, round, sum or subtract numbers; copy every number exactly as given. If the facts do not answer the question, say so briefly and name which of the available facts could help. General business advice is allowed only when clearly labelled as general and not tied to invented numbers. Return plain text without markdown.\n\nVerified company facts:\n${input.facts}`,
        },
        ...input.history.map((turn) => ({ role: turn.role, content: turn.text })),
        { role: 'user', content: input.question },
      ],
    }),
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`Cloud.ru completion failed with HTTP ${response.status}`)
  const body = (await response.json()) as ChatResponse
  const answer = body.choices?.[0]?.message?.content?.trim()
  if (!answer) throw new Error('Cloud.ru completion response is empty')
  return answer
}
