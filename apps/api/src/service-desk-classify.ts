import {
  maskContactPii,
  topicFromModelJson,
  type AiSpendLedger,
  type ServiceTopic,
} from '@aera/domain'
import {
  completeJsonWithCloudRu,
  type CloudRuFoundationModelsConfig,
  type LlmUsage,
} from './gigachat'
import type { ServiceDeskRouteDeps } from './service-desk'

const SYSTEM =
  'You assign a help-desk ticket to exactly one topic from the supplied catalog. ' +
  'Return JSON {"topicId":"<id>"} using an id from the catalog, or {"topicId":"none"} if none fits. ' +
  'Never invent a topic, never return a label, never use personal data. ' +
  'Phones and emails in the text are already masked.'

export async function classifyServiceTicketTopic(input: {
  subject: string
  description: string
  catalog: readonly ServiceTopic[]
  config: CloudRuFoundationModelsConfig
  onUsage?: (usage: LlmUsage) => void
}): Promise<ServiceTopic | null> {
  if (input.catalog.length === 0) return null
  const text = maskContactPii(`${input.subject}\n${input.description}`.slice(0, 4000))
  const raw = await completeJsonWithCloudRu({
    system: SYSTEM,
    user: JSON.stringify({
      catalog: input.catalog.map((topic) => ({ id: topic.id, label: topic.label })),
      ticket: text,
    }),
    config: input.config,
    ...(input.onUsage ? { onUsage: input.onUsage } : {}),
  })
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return null
  }
  return topicFromModelJson(input.catalog, parsed)
}

/** Production classifier: Cloud.ru GigaChat-3-Pro, volumes on the spend ledger, never plan quota. */
export function cloudRuTicketClassifier(deps: {
  config: CloudRuFoundationModelsConfig
  spend?: AiSpendLedger
  now?: () => Date
}): NonNullable<ServiceDeskRouteDeps['classifyTopic']> {
  const now = deps.now ?? (() => new Date())
  return async (input) => {
    const billed: LlmUsage[] = []
    try {
      return await classifyServiceTicketTopic({
        subject: input.subject,
        description: input.description,
        catalog: input.catalog,
        config: deps.config,
        onUsage: (reported) => {
          billed.push(reported)
        },
      })
    } finally {
      const usage = billed[0]
      if (usage && deps.spend) {
        await deps.spend
          .record({
            id: `ticket_classify:${input.ticketId}`,
            workspaceId: input.workspaceId,
            kind: 'ticket_classify',
            subjectId: input.ticketId,
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            audioMs: null,
            at: now().toISOString(),
          })
          .catch((error: unknown) => {
            console.error(
              '[service-desk] spend record failed:',
              error instanceof Error ? error.message : 'unknown',
            )
          })
      }
    }
  }
}
