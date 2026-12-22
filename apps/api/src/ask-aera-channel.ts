import type { AskAeraLocale } from '@aera/contracts/ask-aera'
import type { AccessPolicyStore } from '@aera/db'
import type { AiRequestMeter, WorkspaceRole } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import {
  answerWorkspaceQuestion,
  openQuestionFacts,
  type WorkspaceQuestionResult,
} from './ask-aera'
import type { AskCrmReader } from './ask-aera-crm-facts'
import { askConsentedRecordDetailQuestion } from './ask-aera-consented-details'
import { moyskladScopeQuestion } from './ask-aera-moysklad-scope'
import type { AskProductFactsReader } from './ask-aera-product-facts'
import { askRestNativeQuestion } from './ask-aera-source-native-question'
import { isExternalWriteRequest, isUnboundConfirmation } from './external-write-policy'
import {
  answerOpenWithCloudRu,
  assistantIdentityAnswer,
  asksAboutAssistantOrigin,
  type CloudRuFoundationModelsConfig,
  type LlmUsage,
} from './gigachat'

/** What a chat channel (Telegram, MAX) needs to answer with the model, as the cabinet does. */
export type AskChannelModel = {
  cloudRu: CloudRuFoundationModelsConfig
  productReader?: AskProductFactsReader
  crmReader?: AskCrmReader
  /** Record scopes that limit `crmReader` to what the asking member may read. */
  accessPolicies?: AccessPolicyStore
  ownerName?: (userId: string) => Promise<string | null>
  onUsage?: (workspaceId: string, at: Date) => (usage: LlmUsage) => void
}

export type AskChannelResult =
  | { kind: 'model'; text: string }
  /** Core's own outcome: no model, a security/grant answer, or the model failed. */
  | { kind: 'core'; outcome: WorkspaceQuestionResult }

/**
 * User decision 12.11.2026: the bots answer like Ask in the cabinet. Core computes the
 * answer, the model explains it in its own words from all imported data; one question
 * spends one request. Write requests, grant answers and owner field reads stay Core's.
 */
const inFlightChannelRequests = new Map<string, number>()

export async function answerChannelQuestion(input: {
  model: AskChannelModel | undefined
  repo: WorkspaceRepository
  message: string
  locale: AskAeraLocale
  at: Date
  actorId: string
  actorRole?: WorkspaceRole
  aiRequests: AiRequestMeter
  frozen: boolean
}): Promise<AskChannelResult> {
  const { model, repo, message, locale, at } = input
  if (asksAboutAssistantOrigin(message))
    return { kind: 'model', text: assistantIdentityAnswer(locale) }
  const outcome = await answerWorkspaceQuestion({
    repo,
    message,
    locale,
    at,
    aiRequests: input.aiRequests,
    frozen: input.frozen,
    actorId: input.actorId,
    ...(input.actorRole ? { actorRole: input.actorRole } : {}),
    modelAnswersProducts: Boolean(model?.productReader),
  })
  if (!model || outcome.state !== 'answered') return { kind: 'core', outcome }
  const core = outcome.response
  if (
    core.kind === 'confirmation_required' ||
    isExternalWriteRequest(message) ||
    isUnboundConfirmation(message) ||
    moyskladScopeQuestion(message) !== null ||
    askRestNativeQuestion(message) !== null ||
    askConsentedRecordDetailQuestion(message) !== null
  )
    return { kind: 'core', outcome }
  const coreFact = core.recognized && core.answer.trim() ? core.answer.trim() : null
  if (!coreFact && !(core.kind === 'help' && !core.recognized)) return { kind: 'core', outcome }

  const alreadyPaid = core.aiRequests !== null
  if (!alreadyPaid) {
    const usage = await input.aiRequests.getUsage(repo.workspaceId, at)
    const inFlight = inFlightChannelRequests.get(repo.workspaceId) ?? 0
    if (usage.remaining - inFlight <= 0) return { kind: 'core', outcome }
    inFlightChannelRequests.set(repo.workspaceId, inFlight + 1)
  }
  try {
    const open = await openQuestionFacts({
      repo,
      at,
      locale,
      question: message,
      ...(input.actorRole ? { actorRole: input.actorRole } : {}),
      ...(model.productReader ? { productReader: model.productReader } : {}),
      ...(model.crmReader ? { crmReader: model.crmReader } : {}),
      ...(model.accessPolicies ? { accessPolicies: model.accessPolicies } : {}),
      actorId: input.actorId,
      ...(model.ownerName ? { ownerName: model.ownerName } : {}),
    })
    const facts = coreFact
      ? `${open.facts}\n\nAERA's own calculation for this exact question (authoritative; use these numbers and periods as given, explain them in your own words):\n${coreFact.slice(0, 6000)}`
      : open.facts
    const text = await answerOpenWithCloudRu({
      question: message,
      facts,
      history: [],
      locale,
      config: model.cloudRu,
      ...(model.onUsage ? { onUsage: model.onUsage(repo.workspaceId, at) } : {}),
    })
    if (!alreadyPaid) await input.aiRequests.consume(repo.workspaceId, at)
    return { kind: 'model', text }
  } catch (error) {
    console.error(
      '[ask-aera] channel model answer failed; using Core answer:',
      error instanceof Error ? error.message : error,
    )
    return { kind: 'core', outcome }
  } finally {
    if (!alreadyPaid) {
      const current = (inFlightChannelRequests.get(repo.workspaceId) ?? 1) - 1
      if (current <= 0) inFlightChannelRequests.delete(repo.workspaceId)
      else inFlightChannelRequests.set(repo.workspaceId, current)
    }
  }
}

const escapeHtml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/** Model text («- » lists, **bold**) as Telegram HTML. */
export function modelTextToTelegramHtml(text: string): string {
  return escapeHtml(text)
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[-*]\s+/gm, '• ')
}

/** Model text as plain text for MAX. */
export function modelTextToPlain(text: string): string {
  return text
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[-*]\s+/gm, '• ')
}
