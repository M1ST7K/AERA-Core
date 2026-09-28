export const AI_TASKS = ['grounded_narrative', 'investigation_summary'] as const
export type AiTask = (typeof AI_TASKS)[number]

export type AiPrompt = {
  version: string
  system: string
  input: string
}

export type AiProviderRequest = {
  task: AiTask
  model: string
  prompt: AiPrompt
  maxOutputTokens: number
  temperature: number
}

export type AiUsage = {
  inputTokens: number
  outputTokens: number
  costMicros: number
}

export type AiProviderResult = {
  text: string
  usage: AiUsage
}

export interface AiProvider {
  readonly id: string
  generate(request: AiProviderRequest): Promise<AiProviderResult>
}

export type AiModelRoute = {
  task: AiTask
  providerId: string
  model: string
  maxOutputTokens: number
  maxCostMicros: number
}

export type AiBudgetPolicy = {
  maxCallsPerWorkspaceDay: number
  maxCostMicrosPerWorkspaceDay: number
  maxOutputTokensPerCall: number
}

export type AiUsageBucket = {
  workspaceId: string
  day: string
  calls: number
  inputTokens: number
  outputTokens: number
  costMicros: number
}

export interface AiUsageLedger {
  get(workspaceId: string, day: string): Promise<AiUsageBucket>
  add(workspaceId: string, day: string, usage: AiUsage): Promise<AiUsageBucket>
}

const emptyBucket = (workspaceId: string, day: string): AiUsageBucket => ({
  workspaceId,
  day,
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  costMicros: 0,
})

export class MemoryAiUsageLedger implements AiUsageLedger {
  private readonly buckets = new Map<string, AiUsageBucket>()

  async get(workspaceId: string, day: string): Promise<AiUsageBucket> {
    return { ...(this.buckets.get(`${workspaceId}:${day}`) ?? emptyBucket(workspaceId, day)) }
  }

  async add(workspaceId: string, day: string, usage: AiUsage): Promise<AiUsageBucket> {
    const key = `${workspaceId}:${day}`
    const current = this.buckets.get(key) ?? emptyBucket(workspaceId, day)
    const next = {
      ...current,
      calls: current.calls + 1,
      inputTokens: current.inputTokens + usage.inputTokens,
      outputTokens: current.outputTokens + usage.outputTokens,
      costMicros: current.costMicros + usage.costMicros,
    }
    this.buckets.set(key, next)
    return { ...next }
  }
}
