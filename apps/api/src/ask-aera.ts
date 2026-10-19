import type { AskAeraLocale, AskAeraResponseDto, AskAeraSourceDto } from '@aera/contracts/ask-aera'
import type { AiRequestMeter, AiRequestUsage } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace } from '@aera/semantic-layer'
import { gigaChatConfigFromEnv, improveWithGigaChat } from './gigachat'
import {
  aiLimitReached,
  answerChanges,
  answerMetric,
  composeSources,
  interpretQuestion,
  questionHelp,
  windowFor,
  workspaceFrozen,
} from './telegram-text'

export type WorkspaceQuestionResult =
  | { state: 'answered'; response: AskAeraResponseDto; telegramHtml: string }
  | { state: 'limit'; usage: AiRequestUsage; telegramHtml: string }
  | { state: 'frozen'; telegramHtml: string }
  | { state: 'meter-unavailable' }

function telegramHtmlToPlainText(value: string): string {
  return value
    .replace(/<\/?(?:b|i)>/g, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

async function windowAnalysis(repo: WorkspaceRepository, at: Date, requestedDays: number) {
  const workspace = await repo.getWorkspace()
  const window = windowFor(at, requestedDays, workspace.entitlements.historyDays)
  const analysis = await analyzeWorkspace(repo, {
    period: window.period,
    comparison: window.comparison,
    now: at,
  })
  return { analysis, days: window.days }
}

function sourceDtos(
  connections: Awaited<ReturnType<WorkspaceRepository['listConnections']>>,
): AskAeraSourceDto[] {
  return connections
    .filter((connection) => connection.health.status !== 'disconnected')
    .map((connection) => ({
      id: connection.id,
      displayName: connection.displayName,
      status: connection.health.status,
    }))
}

async function aiAnswer(message: string, factualAnswer: string, locale: AskAeraLocale): Promise<string> {
  const config = gigaChatConfigFromEnv(process.env)
  if (!config) return factualAnswer
  try {
    return await improveWithGigaChat({ question: message, factualAnswer, locale, config })
  } catch (error) {
    console.error('[gigachat] Ask AERA fallback:', error instanceof Error ? error.message : error)
    return factualAnswer
  }
}

export async function answerWorkspaceQuestion(input: {
  repo: WorkspaceRepository
  message: string
  locale: AskAeraLocale
  at: Date
  aiRequests?: AiRequestMeter
  frozen?: boolean
}): Promise<WorkspaceQuestionResult> {
  const intent = interpretQuestion(input.message.slice(0, 500))
  if (!intent) {
    const telegramHtml = questionHelp(input.locale)
    return {
      state: 'answered',
      telegramHtml,
      response: {
        workspaceId: input.repo.workspaceId,
        recognized: false,
        kind: 'help',
        answer: telegramHtmlToPlainText(telegramHtml),
        periodDays: null,
        sources: [],
        aiRequests: null,
      },
    }
  }

  if (input.frozen) return { state: 'frozen', telegramHtml: workspaceFrozen(input.locale) }

  if (intent.kind === 'sources') {
    const connections = await input.repo.listConnections()
    const telegramHtml = composeSources(connections, input.locale)
    return {
      state: 'answered',
      telegramHtml,
      response: {
        workspaceId: input.repo.workspaceId,
        recognized: true,
        kind: 'sources',
        answer: telegramHtmlToPlainText(telegramHtml),
        periodDays: null,
        sources: sourceDtos(connections),
        aiRequests: null,
      },
    }
  }

  if (!input.aiRequests) return { state: 'meter-unavailable' }
  const quota = await input.aiRequests.consume(input.repo.workspaceId, input.at)
  if (!quota.allowed)
    return {
      state: 'limit',
      usage: quota.usage,
      telegramHtml: aiLimitReached(quota.usage, input.locale),
    }

  const { analysis, days } = await windowAnalysis(input.repo, input.at, intent.days)
  const telegramHtml =
    intent.kind === 'changes'
      ? answerChanges(analysis, days, input.locale)
      : answerMetric(analysis, intent, days, input.locale)
  const factualAnswer = telegramHtmlToPlainText(telegramHtml)
  const answer = await aiAnswer(input.message, factualAnswer, input.locale)

  return {
    state: 'answered',
    telegramHtml,
    response: {
      workspaceId: input.repo.workspaceId,
      recognized: true,
      kind: intent.kind,
      answer,
      periodDays: days,
      sources: sourceDtos(analysis.connections),
      aiRequests: quota.usage,
    },
  }
}
