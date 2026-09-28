import {
  MemoryAiUsageLedger,
  type AiBudgetPolicy,
  type AiModelRoute,
  type AiPrompt,
  type AiProvider,
  type AiTask,
  type AiUsage,
  type AiUsageBucket,
  type AiUsageLedger,
} from './provider'

export const AI_GATEWAY_ERROR_CODES = [
  'ROUTE_NOT_CONFIGURED',
  'PROVIDER_NOT_CONFIGURED',
  'DAILY_CALL_LIMIT',
  'DAILY_COST_LIMIT',
  'PROVIDER_FAILED',
  'INVALID_PROVIDER_RESPONSE',
] as const

export type AiGatewayErrorCode = (typeof AI_GATEWAY_ERROR_CODES)[number]

export class AiGatewayError extends Error {
  constructor(
    readonly code: AiGatewayErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'AiGatewayError'
  }
}

export type AiGeneration = {
  text: string
  providerId: string
  model: string
  promptVersion: string
  usage: AiUsage
  usageAfter: AiUsageBucket
}

export type AiGatewayOptions = {
  providers: readonly AiProvider[]
  routes: readonly AiModelRoute[]
  budget: AiBudgetPolicy
  ledger?: AiUsageLedger
  now?: () => Date
}

function validUsage(usage: AiUsage): boolean {
  return [usage.inputTokens, usage.outputTokens, usage.costMicros].every(
    (value) => Number.isSafeInteger(value) && value >= 0,
  )
}

const utcDay = (date: Date) => date.toISOString().slice(0, 10)

export class AiGateway {
  private readonly providers: ReadonlyMap<string, AiProvider>
  private readonly routes: ReadonlyMap<AiTask, AiModelRoute>
  private readonly budget: AiBudgetPolicy
  private readonly ledger: AiUsageLedger
  private readonly now: () => Date

  constructor(options: AiGatewayOptions) {
    this.providers = new Map(options.providers.map((provider) => [provider.id, provider]))
    this.routes = new Map(options.routes.map((route) => [route.task, route]))
    this.budget = options.budget
    this.ledger = options.ledger ?? new MemoryAiUsageLedger()
    this.now = options.now ?? (() => new Date())
  }

  async usage(workspaceId: string): Promise<AiUsageBucket> {
    return this.ledger.get(workspaceId, utcDay(this.now()))
  }

  async generate(workspaceId: string, task: AiTask, prompt: AiPrompt): Promise<AiGeneration> {
    const route = this.routes.get(task)
    if (!route)
      throw new AiGatewayError('ROUTE_NOT_CONFIGURED', `No AI route configured for ${task}`)
    const provider = this.providers.get(route.providerId)
    if (!provider)
      throw new AiGatewayError(
        'PROVIDER_NOT_CONFIGURED',
        `AI provider ${route.providerId} is not configured`,
      )

    const day = utcDay(this.now())
    const current = await this.ledger.get(workspaceId, day)
    if (current.calls >= this.budget.maxCallsPerWorkspaceDay)
      throw new AiGatewayError('DAILY_CALL_LIMIT', 'Daily AI call limit reached')
    if (current.costMicros + route.maxCostMicros > this.budget.maxCostMicrosPerWorkspaceDay)
      throw new AiGatewayError('DAILY_COST_LIMIT', 'Daily AI cost limit would be exceeded')

    const maxOutputTokens = Math.min(route.maxOutputTokens, this.budget.maxOutputTokensPerCall)
    let result
    try {
      result = await provider.generate({
        task,
        model: route.model,
        prompt,
        maxOutputTokens,
        temperature: 0,
      })
    } catch (error) {
      if (error instanceof AiGatewayError) throw error
      throw new AiGatewayError(
        'PROVIDER_FAILED',
        error instanceof Error ? error.message : 'AI provider failed',
      )
    }

    if (!result.text.trim() || !validUsage(result.usage))
      throw new AiGatewayError('INVALID_PROVIDER_RESPONSE', 'AI provider returned invalid output')

    const usageAfter = await this.ledger.add(workspaceId, day, result.usage)
    if (
      result.usage.costMicros > route.maxCostMicros ||
      usageAfter.costMicros > this.budget.maxCostMicrosPerWorkspaceDay
    )
      throw new AiGatewayError('DAILY_COST_LIMIT', 'AI provider exceeded the configured cost limit')

    return {
      text: result.text.trim(),
      providerId: provider.id,
      model: route.model,
      promptVersion: prompt.version,
      usage: result.usage,
      usageAfter,
    }
  }
}
