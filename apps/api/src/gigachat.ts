export type GigaChatConfig = {
  credentials: string
  scope: 'GIGACHAT_API_PERS' | 'GIGACHAT_API_B2B' | 'GIGACHAT_API_CORP'
  model: string
}

type TokenResponse = { access_token?: string }
type ChatResponse = { choices?: Array<{ message?: { content?: string } }> }

const API_BASE = 'https://api.giga.chat'
let cachedToken: { value: string; expiresAt: number } | undefined

export function gigaChatConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): GigaChatConfig | undefined {
  const credentials = env['GIGACHAT_CREDENTIALS']?.trim()
  if (!credentials) return undefined
  const scope = env['GIGACHAT_SCOPE']?.trim() || 'GIGACHAT_API_PERS'
  if (scope !== 'GIGACHAT_API_PERS' && scope !== 'GIGACHAT_API_B2B' && scope !== 'GIGACHAT_API_CORP')
    throw new Error('GIGACHAT_SCOPE must be GIGACHAT_API_PERS, GIGACHAT_API_B2B or GIGACHAT_API_CORP')
  return { credentials, scope, model: env['GIGACHAT_MODEL']?.trim() || 'GigaChat-2-Max' }
}

async function accessToken(config: GigaChatConfig): Promise<string> {
  const now = Date.now()
  if (cachedToken && cachedToken.expiresAt > now + 60_000) return cachedToken.value
  const response = await fetch(`${API_BASE}/api/v2/oauth`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${config.credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      RqUID: crypto.randomUUID(),
    },
    body: new URLSearchParams({ scope: config.scope }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`GigaChat OAuth failed with HTTP ${response.status}`)
  const body = (await response.json()) as TokenResponse
  if (!body.access_token) throw new Error('GigaChat OAuth response has no access_token')
  cachedToken = { value: body.access_token, expiresAt: now + 29 * 60_000 }
  return body.access_token
}

export async function improveWithGigaChat(input: {
  question: string
  factualAnswer: string
  locale: 'ru' | 'en'
  config: GigaChatConfig
}): Promise<string> {
  const token = await accessToken(input.config)
  const language = input.locale === 'ru' ? 'Russian' : 'English'
  const response = await fetch(`${API_BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      model: input.config.model,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: `You are AERA, a concise business intelligence assistant. Answer in ${language}. Use ONLY the supplied factual business answer. Never invent metrics, dates, causes, sources or recommendations unsupported by it. Preserve all numbers and their meaning. Return plain text without markdown.`,
        },
        {
          role: 'user',
          content: `User question:\n${input.question}\n\nVerified factual answer:\n${input.factualAnswer}`,
        },
      ],
    }),
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`GigaChat completion failed with HTTP ${response.status}`)
  const body = (await response.json()) as ChatResponse
  const answer = body.choices?.[0]?.message?.content?.trim()
  if (!answer) throw new Error('GigaChat completion response is empty')
  return answer
}
