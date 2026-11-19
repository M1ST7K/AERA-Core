import type {
  AskAeraBoundContextDto,
  AskAeraBoundEvidenceDto,
  AskAeraLocale,
  AskAeraResponseDto,
  AskAeraSourceDto,
  RevenueInvestigationDto,
} from '@aera/contracts/ask-aera'
import {
  workspaceRoleHasPermission,
  type WorkspaceRole,
  type AiRequestMeter,
  type AiRequestUsage,
} from '@aera/domain'
import type { AccessPolicyStore } from '@aera/db'
import type { WorkspaceRepository } from '@aera/ingestion'
import { isMetricKey, siteTrafficForPeriod, type MetricKey } from '@aera/metrics'
import { analyzeWorkspace, insightFingerprint, type WorkspaceAnalysis } from '@aera/semantic-layer'
import {
  aiLimitReached,
  answerChanges,
  answerMetric,
  composeSources,
  describeInsight,
  escapeHtml,
  formatValue,
  interpretQuestion,
  METRIC_LABELS,
  metricLabel,
  questionHelp,
  windowFor,
  workspaceFrozen,
} from './telegram-text'
import {
  canReadSourceCoverage,
  MAX_SOURCES_IN_PROMPT,
  sourceCoverageFactsFromCounts,
} from './ask-aera-source-coverage'
import { analyticsTrafficQuestion, observedProviderTraffic } from './ask-aera-traffic'
import {
  asksForAskDataInventory,
  asksForAskRecordCounts,
  askRecordCountDays,
  askSourceCapabilityInventory,
} from './ask-aera-data-tools'
import { canRunAskReadTool, runAskReadTool } from './ask-aera-tools'
import type { AskFieldReadReader } from './ask-aera-field-read'
import {
  askConsentedRecordDetailQuestion,
  renderConsentedFieldValue,
} from './ask-aera-consented-details'
import { askTimelineQuestion } from './ask-aera-timeline'
import { askRestNativeQuestion, renderAskRestNativeAnswer } from './ask-aera-source-native-question'
import type { AskRestResourceArgs, AskRestResourceResult } from './ask-aera-source-native'
import {
  isProductSalesRankingQuestion,
  isConnectedMoysklad,
  moyskladCatalogQuestion,
  unverifiedProductSalesMessage,
} from './ask-aera-product-coverage'
import {
  answerMoyskladScope,
  moyskladScopeQuestion,
  type AskMoyskladScopeReader,
} from './ask-aera-moysklad-scope'
import { investigateRevenue, investigationText } from './revenue-investigation'
import {
  loadProductFacts,
  productFactsText,
  productQuestion,
  type AskProductFactsReader,
} from './ask-aera-product-facts'
import { askModelCrmReader, crmFactsText, type AskCrmReader } from './ask-aera-crm-facts'
import { recordFactsText } from './ask-aera-record-facts'
import { recordValueEvent } from './value-events'
import {
  caveatsBlock,
  followUpsFor,
  historyLimitation,
  investigationBlocks,
  metricBlock,
  trustLimitations,
} from './ask-agent/blocks'
import type { AskBlockDto } from '@aera/contracts/ask-aera'
import {
  externalWriteConfirmationMessage,
  isExternalWriteRequest,
  isUnboundConfirmation,
} from './external-write-policy'

export const FIRST_REVENUE_BRIEF_ID = 'first'

export type AskAeraQuestionContext = {
  briefId?: string
  insightId?: string
  metricKeys?: string[]
  evidenceKeys?: string[]
}

export type WorkspaceQuestionResult =
  | { state: 'answered'; response: AskAeraResponseDto; telegramHtml: string }
  | { state: 'limit'; usage: AiRequestUsage; telegramHtml: string }
  | { state: 'frozen'; telegramHtml: string }
  | { state: 'meter-unavailable' }
  | { state: 'not-found'; code: 'INSIGHT_NOT_FOUND' | 'BRIEF_NOT_FOUND' }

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

function emptyContext(): AskAeraBoundContextDto {
  return { briefId: null, insightId: null, metricKeys: [], evidence: [] }
}

function coreEvidence(
  analysis: WorkspaceAnalysis,
  keys: readonly string[],
): AskAeraBoundEvidenceDto[] {
  const unique = [...new Set(keys.filter(isMetricKey))]
  return unique.map((key) => {
    const current = analysis.current.metrics[key]
    const previous = analysis.comparison.metrics[key]
    return {
      metricKey: key,
      current: current.value,
      comparison: previous.value,
      unit: current.unit,
    }
  })
}

function hasStructuredBind(context: AskAeraQuestionContext | undefined): boolean {
  return Boolean(
    context?.briefId ||
    context?.insightId ||
    (context?.metricKeys && context.metricKeys.length > 0) ||
    (context?.evidenceKeys && context.evidenceKeys.length > 0),
  )
}

function answerBoundMetrics(
  analysis: WorkspaceAnalysis,
  keys: readonly MetricKey[],
  days: number,
  locale: AskAeraLocale,
): string {
  return keys
    .map((key) => answerMetric(analysis, { kind: 'metric', metric: key, days }, days, locale))
    .join('\n\n')
}

function answerBoundInsight(
  analysis: WorkspaceAnalysis,
  insight: WorkspaceAnalysis['insights'][number],
  locale: AskAeraLocale,
): string {
  const lines = [`<b>${describeInsight(insight, locale)}</b>`, '']
  for (const item of insight.evidence) {
    if (item.unit === 'text') continue
    const key = isMetricKey(item.metricKey) ? item.metricKey : undefined
    const label = key ? metricLabel(key, locale) : item.metricKey
    const current = key
      ? formatValue(analysis.current.metrics[key], locale)
      : item.current === null
        ? '—'
        : String(item.current)
    lines.push(`${label}: <b>${current}</b>`)
  }
  return lines.join('\n')
}

export function verifiedFactsForLlm(context: AskAeraBoundContextDto): string {
  if (context.evidence.length === 0) return ''
  return context.evidence
    .map(
      (item) =>
        `${item.metricKey}: current=${item.current === null ? 'unavailable' : item.current} comparison=${item.comparison === null ? 'unavailable' : item.comparison} unit=${item.unit}`,
    )
    .join('\n')
}

export async function answerWorkspaceQuestion(input: {
  repo: WorkspaceRepository
  message: string
  locale: AskAeraLocale
  at: Date
  aiRequests?: AiRequestMeter
  frozen?: boolean
  actorId?: string
  actorRole?: WorkspaceRole
  scopeReader?: AskMoyskladScopeReader
  fieldReader?: AskFieldReadReader
  /** Safe resource lookups from any REST integration, never raw provider proxy. */
  liveRestReader?: (input: {
    repo: WorkspaceRepository
    actorId: string
    args: AskRestResourceArgs
  }) => Promise<AskRestResourceResult>
  context?: AskAeraQuestionContext
  /**
   * The caller will answer free-form questions with the model and product facts
   * (catalog, stock, per-item sales). Product catalog/ranking questions are then
   * handed to it instead of the fixed coverage replies.
   */
  modelAnswersProducts?: boolean
}): Promise<WorkspaceQuestionResult> {
  const bind = input.context ?? {}
  if (
    input.modelAnswersProducts &&
    !hasStructuredBind(bind) &&
    !isExternalWriteRequest(input.message) &&
    !isUnboundConfirmation(input.message) &&
    moyskladScopeQuestion(input.message) === null &&
    (moyskladCatalogQuestion(input.message) !== null ||
      isProductSalesRankingQuestion(input.message) ||
      stockQuestion(input.message))
  ) {
    if (input.frozen) return { state: 'frozen', telegramHtml: workspaceFrozen(input.locale) }
    const help = questionHelp(input.locale)
    return {
      state: 'answered',
      telegramHtml: help,
      response: {
        workspaceId: input.repo.workspaceId,
        recognized: false,
        kind: 'help',
        answer: telegramHtmlToPlainText(help),
        periodDays: null,
        sources: [],
        aiRequests: null,
        context: emptyContext(),
      },
    }
  }
  // The same fail-closed answer is used by Website/Telegram/MAX/MCP through this service.
  // A natural-language instruction (or a later unbound "yes") can never authorize a write.
  const isChange = isExternalWriteRequest(input.message)
  const unboundConfirmation = isUnboundConfirmation(input.message)
  if (isChange || unboundConfirmation) {
    const message = externalWriteConfirmationMessage(input.locale, unboundConfirmation)
    return {
      state: 'answered',
      telegramHtml: message,
      response: {
        workspaceId: input.repo.workspaceId,
        recognized: true,
        kind: 'confirmation_required',
        answer: message,
        periodDays: null,
        sources: [],
        aiRequests: null,
        context: emptyContext(),
      },
    }
  }
  // Answer owner grant and actual import-coverage questions from Core metadata, never an LLM.
  const scopeMode = !hasStructuredBind(bind) ? moyskladScopeQuestion(input.message) : null
  if (scopeMode) {
    if (input.frozen) return { state: 'frozen', telegramHtml: workspaceFrozen(input.locale) }
    const permitted =
      input.actorRole === 'owner' &&
      workspaceRoleHasPermission(input.actorRole, 'integrations.manage') &&
      workspaceRoleHasPermission(input.actorRole, 'integrations.read')
    const value = permitted
      ? await answerMoyskladScope({
          repo: input.repo,
          mode: scopeMode,
          locale: input.locale,
          at: input.at,
          ...(input.scopeReader ? { reader: input.scopeReader } : {}),
        })
      : {
          answer:
            input.locale === 'ru'
              ? 'Проверить разрешения МойСклад может только владелец этого рабочего пространства.'
              : 'Only the workspace owner may inspect MoySklad archive permissions.',
          source: null,
        }
    if (input.actorId) {
      await recordValueEvent(input.repo, {
        actorId: input.actorId,
        kind: 'ASK_AERA',
        targetType: 'ask_aera',
        targetId: input.repo.workspaceId,
        at: input.at,
        details: {
          recognized: true,
          askKind: 'open',
          readTool:
            scopeMode === 'permissions' ? 'moysklad.archive_grant' : 'moysklad.archive_coverage',
        },
      })
    }
    return {
      state: 'answered',
      telegramHtml: value.answer,
      response: {
        workspaceId: input.repo.workspaceId,
        recognized: true,
        kind: 'open',
        answer: value.answer,
        periodDays: null,
        sources: value.source ? sourceDtos([value.source]) : [],
        aiRequests: null,
        context: emptyContext(),
      },
    }
  }

  // Provider-specific traffic is already present as tenant-scoped, stored canonical
  // observations. Answer those facts directly rather than claiming the integration
  // is invisible or asking the LLM to invent channel/unique-user detail.
  const trafficProvider = !hasStructuredBind(bind) ? analyticsTrafficQuestion(input.message) : null
  if (trafficProvider) {
    if (input.frozen) return { state: 'frozen', telegramHtml: workspaceFrozen(input.locale) }
    const permitted =
      input.actorRole !== undefined &&
      workspaceRoleHasPermission(input.actorRole, 'analytics.read') &&
      workspaceRoleHasPermission(input.actorRole, 'integrations.read')
    let answer: string
    let sources: AskAeraSourceDto[] = []
    let days: number | null = null
    if (!permitted) {
      answer =
        input.locale === 'ru'
          ? 'Для чтения статистики подключённых источников нужны права на интеграции и аналитику.'
          : 'Viewing connected-source traffic requires integrations and analytics read permissions.'
    } else {
      const workspace = await input.repo.getWorkspace()
      const window = windowFor(
        input.at,
        askRecordCountDays(input.message),
        workspace.entitlements.historyDays,
      )
      const connections = await input.repo.listConnections()
      const records = await input.repo.listRecords()
      const result = observedProviderTraffic({
        workspaceId: input.repo.workspaceId,
        provider: trafficProvider,
        connections,
        records,
        period: window.period,
        days: window.days,
        locale: input.locale,
      })
      answer = result.answer
      sources = result.source ? sourceDtos([result.source]) : []
      days = window.days
    }
    if (input.actorId) {
      await recordValueEvent(input.repo, {
        actorId: input.actorId,
        kind: 'ASK_AERA',
        targetType: 'ask_aera',
        targetId: input.repo.workspaceId,
        at: input.at,
        details: { recognized: true, askKind: 'metric', readTool: 'metrics.snapshot' },
      })
    }
    return {
      state: 'answered',
      telegramHtml: answer,
      response: {
        workspaceId: input.repo.workspaceId,
        recognized: true,
        kind: 'metric',
        answer,
        periodDays: days,
        sources,
        aiRequests: null,
        context: emptyContext(),
      },
    }
  }

  // A warehouse catalog question must read tenant-scoped stored facts instead of
  // falling through to generic HELP. Imported cards never imply live stock balances.
  const catalogMode = !hasStructuredBind(bind) ? moyskladCatalogQuestion(input.message) : null
  if (catalogMode) {
    if (input.frozen) return { state: 'frozen', telegramHtml: workspaceFrozen(input.locale) }
    const permitted =
      input.actorRole !== undefined &&
      workspaceRoleHasPermission(input.actorRole, 'analytics.read') &&
      workspaceRoleHasPermission(input.actorRole, 'integrations.read')
    let answer: string
    let sources: AskAeraSourceDto[] = []
    if (!permitted) {
      answer =
        input.locale === 'ru'
          ? 'Для чтения данных каталога нужны права на интеграции и аналитику.'
          : 'Reading stored catalog data requires integrations and analytics permissions.'
    } else {
      const connections = await input.repo.listConnections()
      const linked = connections.filter(
        (connection) =>
          connection.workspaceId === input.repo.workspaceId && isConnectedMoysklad(connection),
      )
      if (linked.length !== 1) {
        answer =
          input.locale === 'ru'
            ? linked.length === 0
              ? 'В этом рабочем пространстве нет действующего подключения МойСклад.'
              : 'Подключено несколько аккаунтов МойСклад. Уточните, каталог какого подключения нужен.'
            : linked.length === 0
              ? 'No active MoySklad connection is available in this workspace.'
              : 'Multiple MoySklad accounts are connected. Select the source to inspect.'
      } else {
        const source = linked[0]!
        sources = sourceDtos([source])
        // This answer scales with the source index, not with every tenant
        // record (including Airtable/CRM PII) being loaded into Ask memory.
        const count = await input.repo.countStoredProductCards(source.id)
        answer =
          input.locale === 'ru'
            ? 'По подключению МойСклад в AERA сохранено ' +
              count +
              ' активных канонических карточек товаров/услуг. Это количество записей, ' +
              'а не текущие остатки или подтверждённый полный каталог провайдера.'
            : 'AERA has ' +
              count +
              ' active canonical product/service cards from MoySklad. ' +
              'This is a count of stored records, not live stock balances or a verified complete catalog.'
        if (input.actorRole && canRunAskReadTool(input.actorRole, 'products.sales_coverage')) {
          try {
            const coverage = await runAskReadTool({
              repo: input.repo,
              role: input.actorRole,
              tool: 'products.sales_coverage',
              at: input.at,
              ...(input.scopeReader ? { scopeReader: input.scopeReader } : {}),
            })
            const evidence = coverage.retailImportEvidence?.[0]
            if (evidence && evidence.connectionId === source.id) {
              const product = evidence.collections.find((item) => item.collection === 'product')
              if (product && Number.isSafeInteger(product.storedRows) && product.storedRows >= 0) {
                answer +=
                  input.locale === 'ru'
                    ? ' В отдельно разрешённом архиве сохранено ' +
                      product.storedRows +
                      ' записей коллекции product; это другой слой данных, не прибавляемый к каноническим карточкам.'
                    : ' The separately consented archive has ' +
                      product.storedRows +
                      ' stored product collection rows, a distinct layer not added to canonical cards.'
              }
            }
          } catch {
            // A failed consented archive inspection never becomes a fabricated zero.
          }
        }
        if (catalogMode === 'coverage') {
          answer +=
            input.locale === 'ru'
              ? ' Состав хранимых данных зависит от настроенных ресурсов и прав; сырые поля и складские остатки из этого ответа недоступны.'
              : 'Available fields depend on enabled resources and permissions; raw fields and inventory balances are not exposed here.'
        }
      }
    }
    if (input.actorId) {
      await recordValueEvent(input.repo, {
        actorId: input.actorId,
        kind: 'ASK_AERA',
        targetType: 'ask_aera',
        targetId: input.repo.workspaceId,
        at: input.at,
        details: { recognized: true, askKind: 'open', readTool: 'products.sales_coverage' },
      })
    }
    return {
      state: 'answered',
      telegramHtml: answer,
      response: {
        workspaceId: input.repo.workspaceId,
        recognized: true,
        kind: 'open',
        answer,
        periodDays: null,
        sources,
        aiRequests: null,
        context: emptyContext(),
      },
    }
  }

  // A product ranking is not a generic deal-count/revenue question. Never route a
  // coverage gap to a model supplied only with totals and named customer records.
  if (isProductSalesRankingQuestion(input.message) && !hasStructuredBind(bind)) {
    if (input.frozen) return { state: 'frozen', telegramHtml: workspaceFrozen(input.locale) }
    const permitted =
      input.actorRole !== undefined &&
      workspaceRoleHasPermission(input.actorRole, 'analytics.read') &&
      workspaceRoleHasPermission(input.actorRole, 'integrations.read')
    // Source identities and provider metadata are both tenant- and role-scoped.
    const connections = permitted ? await input.repo.listConnections() : []
    const moysklad = connections.filter(isConnectedMoysklad)
    let answer = unverifiedProductSalesMessage(moysklad.length > 0, input.locale)
    if (
      permitted &&
      input.actorRole &&
      canRunAskReadTool(input.actorRole, 'products.sales_coverage')
    ) {
      try {
        const coverage = await runAskReadTool({
          repo: input.repo,
          role: input.actorRole,
          tool: 'products.sales_coverage',
          at: input.at,
          ...(input.scopeReader ? { scopeReader: input.scopeReader } : {}),
        })
        const evidence = coverage.retailImportEvidence?.[0]
        const reason = coverage.reason
        if (evidence) {
          const pending = evidence.positions.reduce((sum, p) => sum + p.documentsPending, 0)
          const processed = evidence.positions.reduce((sum, p) => sum + p.documentsReadToEnd, 0)
          const positionRows = evidence.positions.reduce((sum, p) => sum + p.storedPositionRows, 0)
          const missing = evidence.missingConsentCollections.length
          answer =
            input.locale === 'ru'
              ? `МойСклад подключён. По разрешённому архиву AERA прочитала ${processed} документов с товарными позициями и сохранила ${positionRows} строк; ожидают обработки ${pending} документов. ${missing > 0 ? `Ещё нужны разрешения на ${missing} разделов архива.` : 'Разрешения на необходимые разделы предоставлены.'} Это реальная статистика загрузки, но не подтверждение полного охвата продаж и возвратов за выбранный период. Чтобы назвать самый продаваемый товар достоверно, нужна независимая сверка с МойСкладом. Переподключать источник не требуется.`
              : `MoySklad is connected. The consented archive has read ${processed} documents with product line items and stored ${positionRows} rows; ${pending} documents are pending. ${missing > 0 ? `Read consent is still missing for ${missing} archive sections.` : 'Read consent exists for the required sections.'} These are actual import counters, not proof of complete sales-and-returns coverage for the selected period. A reliable best seller requires independent reconciliation with MoySklad. No reconnection is needed.`
        } else if (moysklad.length > 0) {
          const reasons: Record<string, { ru: string; en: string }> = {
            OWNER_ARCHIVE_CONSENT_MISSING: {
              ru: 'Для проверки позиций продаж нет действующего согласия владельца на архивное чтение.',
              en: 'Owner archive-read consent is missing; line-item coverage cannot be checked.',
            },
            ARCHIVE_POSITION_COVERAGE_READER_UNAVAILABLE: {
              ru: 'Проверка позиций в архиве сейчас технически недоступна.',
              en: 'Stored position coverage inspection is currently unavailable.',
            },
            ARCHIVE_GRANT_CHANGED_DURING_READ: {
              ru: 'Разрешения архива изменились во время проверки. Повторите вопрос.',
              en: 'Archive consent changed during the check. Try again.',
            },
            MULTIPLE_MOYSKLAD_CONNECTIONS: {
              ru: 'Найдено несколько подключений МойСклад. Выберите нужный источник.',
              en: 'Multiple MoySklad connections found; select the relevant source.',
            },
          }
          const note = reasons[reason ?? '']
          answer +=
            ' ' +
            (note
              ? note[input.locale]
              : input.locale === 'ru'
                ? 'Проверка подтверждённого покрытия позиций сейчас не завершена.'
                : 'Verified line-item coverage is not yet established.')
        }
      } catch {
        // Never claim import progress or disclose warehouse data when scoped
        // archive read / audit failed. ASK still gives a truthful limited answer.
        answer +=
          input.locale === 'ru'
            ? ' Проверка состояния архива временно недоступна.'
            : ' Archive status inspection is temporarily unavailable.'
      }
    }
    if (input.actorId) {
      await recordValueEvent(input.repo, {
        actorId: input.actorId,
        kind: 'ASK_AERA',
        targetType: 'ask_aera',
        targetId: input.repo.workspaceId,
        at: input.at,
        details: {
          recognized: true,
          askKind: 'open',
          readTool: 'products.sales_coverage',
          verified: false,
        },
      })
    }
    return {
      state: 'answered',
      telegramHtml: answer,
      response: {
        workspaceId: input.repo.workspaceId,
        recognized: true,
        kind: 'open',
        answer,
        periodDays: null,
        sources: sourceDtos(moysklad),
        aiRequests: null,
        context: emptyContext(),
      },
    }
  }

  const structured = hasStructuredBind(bind)
  const inventoryQuestion = !structured && asksForAskDataInventory(input.message)
  const recordCountQuestion = !structured && asksForAskRecordCounts(input.message)
  const timelineQuestion = !structured ? askTimelineQuestion(input.message) : null
  const detailQuestion = !structured ? askConsentedRecordDetailQuestion(input.message) : null
  const liveRestQuestion = !structured ? askRestNativeQuestion(input.message) : null
  const intent =
    inventoryQuestion ||
    recordCountQuestion ||
    timelineQuestion ||
    detailQuestion ||
    liveRestQuestion
      ? { kind: 'sources' as const }
      : interpretQuestion(input.message.slice(0, 500))

  if (!intent && !structured) {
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
        context: emptyContext(),
      },
    }
  }

  if (input.frozen) return { state: 'frozen', telegramHtml: workspaceFrozen(input.locale) }

  if (liveRestQuestion) {
    // A user can request only a declared source/resource and explicit fields,
    // never authorize or widen a grant through a natural-language message.
    if (
      !input.actorId ||
      !input.actorRole ||
      !canRunAskReadTool(input.actorRole, 'sources.resource_page')
    ) {
      const denied =
        input.locale === 'ru'
          ? 'Для чтения полей подключённой системы необходимы права владельца рабочего пространства.'
          : 'Only an authorized workspace owner can inspect connected-source fields.'
      return {
        state: 'answered',
        telegramHtml: denied,
        response: {
          workspaceId: input.repo.workspaceId,
          recognized: true,
          kind: 'sources',
          answer: denied,
          periodDays: null,
          sources: [],
          aiRequests: null,
          context: emptyContext(),
        },
      }
    }
    const tool = await runAskReadTool({
      repo: input.repo,
      role: input.actorRole,
      actorId: input.actorId,
      tool: 'sources.resource_page',
      at: input.at,
      liveRestArgs: liveRestQuestion,
      ...(input.liveRestReader ? { liveRestReader: input.liveRestReader } : {}),
    })
    const html = tool.liveRestResource
      ? renderAskRestNativeAnswer(liveRestQuestion, tool.liveRestResource, input.locale)
      : input.locale === 'ru'
        ? 'Чтение полей провайдеров пока выключено. Подключение источника не означает согласия на доступ Ask AERA к его данным.'
        : 'Provider-native field reads are currently disabled. Connecting a source does not grant Ask AERA access to its data.'
    await recordValueEvent(input.repo, {
      actorId: input.actorId,
      kind: 'ASK_AERA',
      targetType: 'ask_aera',
      targetId: input.repo.workspaceId,
      at: input.at,
      details: {
        recognized: true,
        askKind: 'open',
        readTool: 'sources.resource_page',
        resultState: tool.liveRestResource?.state ?? 'disabled',
        rowsReturned: tool.liveRestResource?.returnedRows ?? 0,
      },
    })
    return {
      state: 'answered',
      telegramHtml: html,
      response: {
        workspaceId: input.repo.workspaceId,
        recognized: true,
        kind: 'sources',
        answer: telegramHtmlToPlainText(html),
        periodDays: null,
        sources: [],
        aiRequests: null,
        context: emptyContext(),
      },
    }
  }

  if (detailQuestion) {
    // A natural-language request cannot create, widen or renew any field grant.
    // The existing records.inspect tool checks current workspace owner,
    // entity field scope, consent revision and token before/after the read.
    if (
      !input.actorRole ||
      !input.actorId ||
      !canRunAskReadTool(input.actorRole, 'records.inspect')
    ) {
      const denied =
        input.locale === 'ru'
          ? 'Для чтения полей записи необходимы права владельца рабочего пространства.'
          : 'Only an authorized workspace owner can inspect record fields.'
      return {
        state: 'answered',
        telegramHtml: denied,
        response: {
          workspaceId: input.repo.workspaceId,
          recognized: true,
          kind: 'sources',
          answer: denied,
          periodDays: null,
          sources: [],
          aiRequests: null,
          context: emptyContext(),
        },
      }
    }
    const result = await runAskReadTool({
      repo: input.repo,
      role: input.actorRole,
      actorId: input.actorId,
      tool: 'records.inspect',
      at: input.at,
      fieldArgs: detailQuestion,
      ...(input.fieldReader ? { fieldReader: input.fieldReader } : {}),
    })
    const record = result.fieldInspection
    const title =
      input.locale === 'ru'
        ? '<b>Сохранённые поля AERA по разрешению владельца</b>'
        : '<b>Owner-consented stored AERA fields</b>'
    const lines = record
      ? detailQuestion.fields.map(
          (field) =>
            escapeHtml(field) +
            ': ' +
            escapeHtml(renderConsentedFieldValue(field, record.fields[field], input.locale)),
        )
      : [
          input.locale === 'ru'
            ? 'Поля не доступны: нет действующего разрешения на этот тип/поля, запись или источник недоступны, либо чтение отключено.'
            : 'Fields unavailable: no active authorization for this type/fields, record/source unavailable, or read disabled.',
        ]
    const caveat =
      input.locale === 'ru'
        ? 'Это только сохранённые данные AERA. Полнота провайдера, подтверждённая выручка и доступ для ИИ не установлены.'
        : 'Stored AERA data only. Provider completeness, verified revenue, and permission to disclose to AI are not established.'
    const telegramHtml = [
      title,
      escapeHtml(detailQuestion.connectionId) + ' / ' + escapeHtml(detailQuestion.recordId),
      ...lines,
      caveat,
    ].join('\n')
    return {
      state: 'answered',
      telegramHtml,
      response: {
        workspaceId: input.repo.workspaceId,
        recognized: true,
        kind: 'sources',
        answer: telegramHtmlToPlainText(telegramHtml),
        periodDays: null,
        sources: [],
        aiRequests: null,
        context: emptyContext(),
      },
    }
  }

  if (timelineQuestion) {
    // The first-party question has a fixed, PII-free SQL read plan. Do not send
    // natural-language source requests or the resulting internal IDs to an LLM.
    if (!input.actorRole || !canRunAskReadTool(input.actorRole, 'records.timeline')) {
      const denied =
        input.locale === 'ru'
          ? 'Нет прав на просмотр событий подключённых источников.'
          : 'You lack permission to view connected-source records.'
      return {
        state: 'answered',
        telegramHtml: denied,
        response: {
          workspaceId: input.repo.workspaceId,
          recognized: true,
          kind: 'sources',
          answer: denied,
          periodDays: null,
          sources: [],
          aiRequests: null,
          context: emptyContext(),
        },
      }
    }
    const result = await runAskReadTool({
      repo: input.repo,
      role: input.actorRole,
      tool: 'records.timeline',
      at: input.at,
      timelineArgs: { ...timelineQuestion, limit: 10 },
    })
    const timeline = result.canonicalTimeline!
    const rows = timeline.rows.map(
      (record) =>
        escapeHtml(record.connectionId) +
        ' / ' +
        escapeHtml(record.canonicalType) +
        ' / ' +
        escapeHtml(record.id) +
        ' / ' +
        escapeHtml(record.occurredAt) +
        ' / ' +
        escapeHtml(record.state ?? 'unknown'),
    )
    const heading =
      input.locale === 'ru'
        ? '<b>Сохранённые события AERA по подключённым источникам</b>'
        : '<b>Stored AERA events across connected sources</b>'
    const warning =
      input.locale === 'ru'
        ? 'Отображаются только идентификаторы AERA, тип, время и состояние. Имена, ПДн, исходные документы и поля провайдеров скрыты. Пустой список не означает отсутствие данных у провайдера.'
        : 'Only AERA record IDs, types, times and states are shown. Names, personal data, raw documents and provider fields are withheld. An empty list is not evidence of no provider records.'
    const truncated =
      timeline.nextRowCursor || timeline.nextSourceAfter
        ? input.locale === 'ru'
          ? 'Есть продолжение: постраничный просмотр доступен через Core records.timeline.'
          : 'Further pages are available through Core records.timeline.'
        : ''
    const telegramHtml = [
      heading,
      escapeHtml(timeline.period.from) + ' — ' + escapeHtml(timeline.period.to),
      ...(rows.length > 0
        ? rows
        : [
            input.locale === 'ru'
              ? 'За выбранный период сохранённые события не найдены.'
              : 'No stored events found for the selected period.',
          ]),
      warning,
      ...(truncated ? [truncated] : []),
    ].join('\n')
    return {
      state: 'answered',
      telegramHtml,
      response: {
        workspaceId: input.repo.workspaceId,
        recognized: true,
        kind: 'sources',
        answer: telegramHtmlToPlainText(telegramHtml),
        periodDays: timeline.effectiveDays,
        sources: [],
        aiRequests: null,
        context: emptyContext(),
      },
    }
  }

  if (recordCountQuestion) {
    // Deterministic first-party query across all canonical source types. No model
    // can choose arbitrary record fields, provider endpoints, SQL or row exports.
    if (!input.actorRole || !canRunAskReadTool(input.actorRole, 'records.aggregate')) {
      const denied =
        input.locale === 'ru'
          ? 'Нет прав на анализ записей подключённых источников.'
          : 'You lack permission to analyze records from connected sources.'
      return {
        state: 'answered',
        telegramHtml: denied,
        response: {
          workspaceId: input.repo.workspaceId,
          recognized: true,
          kind: 'sources',
          answer: denied,
          periodDays: null,
          sources: [],
          aiRequests: null,
          context: emptyContext(),
        },
      }
    }
    const result = await runAskReadTool({
      repo: input.repo,
      role: input.actorRole,
      tool: 'records.aggregate',
      at: input.at,
      args: { days: askRecordCountDays(input.message) },
    })
    const aggregate = result.canonicalAggregate!
    const visible = aggregate.rows.slice(0, 25)
    const title =
      input.locale === 'ru'
        ? '<b>Фактически сохранённые записи AERA по источникам и типам</b>'
        : '<b>Stored AERA records by source and type</b>'
    const detail = visible
      .map(
        (item) =>
          escapeHtml(item.connectionId) +
          ' / ' +
          escapeHtml(item.canonicalType) +
          ': ' +
          item.observedRecords,
      )
      .join('\n')
    const warning =
      input.locale === 'ru'
        ? 'Это количество наблюдаемых канонических записей по времени события, не количество записей у провайдера и не подтверждённая выручка. Доступ к исходным документам и полнота источника не доказаны.'
        : 'These are observed canonical record counts by event time, not upstream provider totals or verified revenue. Raw access and source completeness remain unverified.'
    const cut = aggregate.connectionsTruncated || aggregate.rows.length > visible.length
    const telegramHtml =
      title +
      '\n' +
      escapeHtml(aggregate.period.from) +
      ' — ' +
      escapeHtml(aggregate.period.to) +
      '\n' +
      (detail ||
        (input.locale === 'ru'
          ? 'Нет сохранённых записей за период; это не означает ноль данных у провайдера.'
          : 'No stored records in this period; this does not mean the provider has no data.')) +
      '\n' +
      (cut
        ? input.locale === 'ru'
          ? 'Результат неполный: достигнут лимит выборки или отображения.\n'
          : 'Partial result: scan or display limit reached.\n'
        : '') +
      warning
    return {
      state: 'answered',
      telegramHtml,
      response: {
        workspaceId: input.repo.workspaceId,
        recognized: true,
        kind: 'sources',
        answer: telegramHtmlToPlainText(telegramHtml),
        periodDays: Math.round(
          (Date.parse(aggregate.period.to) - Date.parse(aggregate.period.from)) / 86_400_000,
        ),
        sources: [],
        aiRequests: null,
        context: emptyContext(),
        blocks: [
          {
            type: 'table',
            title:
              input.locale === 'ru' ? 'Записи по источникам и типам' : 'Records by source and type',
            columns: [
              { key: 'source', label: input.locale === 'ru' ? 'Источник' : 'Source', unit: 'text' },
              { key: 'type', label: input.locale === 'ru' ? 'Тип' : 'Type', unit: 'text' },
              {
                key: 'records',
                label: input.locale === 'ru' ? 'Записей' : 'Records',
                unit: 'count',
              },
            ],
            rows: visible.map((item) => ({
              source: item.connectionId,
              type: item.canonicalType,
              records: item.observedRecords,
            })),
            currency: null,
            total: aggregate.rows.length,
            truncated: cut,
          },
          {
            type: 'caveats',
            sources: [],
            limitations: [telegramHtmlToPlainText(warning)],
          },
        ],
      },
    }
  }

  if (intent?.kind === 'sources' && !structured) {
    // Connection names themselves are tenant-sensitive metadata. Members without
    // integrations.read must not enumerate configured providers or their counts.
    if (!input.actorRole || !workspaceRoleHasPermission(input.actorRole, 'integrations.read')) {
      const denied =
        input.locale === 'ru'
          ? 'Нет права просматривать подключённые системы этого рабочего пространства.'
          : 'You do not have permission to view this workspace’s integrations.'
      return {
        state: 'answered',
        telegramHtml: denied,
        response: {
          workspaceId: input.repo.workspaceId,
          recognized: true,
          kind: 'sources',
          answer: denied,
          periodDays: null,
          sources: [],
          aiRequests: null,
          context: emptyContext(),
        },
      }
    }
    const connections = await input.repo.listConnections()
    let telegramHtml = composeSources(connections, input.locale)
    if (inventoryQuestion) {
      const inventory = askSourceCapabilityInventory(input.repo.workspaceId, connections)
      const preview = inventory.connections
        .slice(0, 12)
        .map((entry) => {
          const categories = entry.declaredCanonicalTypes.length
            ? entry.declaredCanonicalTypes.join(', ')
            : 'unknown'
          const resources = entry.declaredResources.length
            ? entry.declaredResources
                .slice(0, 8)
                .map((resource) => resource.resource + ':' + resource.canonicalType)
                .join(', ')
            : 'not declared'
          return (
            escapeHtml(entry.connectionId) +
            ': ' +
            escapeHtml(categories) +
            '; ' +
            escapeHtml(resources)
          )
        })
        .join('\n')
      telegramHtml +=
        '\n\n' +
        (input.locale === 'ru'
          ? '<b>Заявленные категории чтения по интеграциям (не проверенные права)</b>'
          : '<b>Declared integration data categories (rights unverified)</b>') +
        '\n' +
        (preview ||
          (input.locale === 'ru' ? 'Нет подключённых источников.' : 'No connected sources.')) +
        '\n' +
        (input.locale === 'ru'
          ? 'Статус подключения не подтверждает права токена, содержимое, полноту загрузки или доступ к данным для ИИ.'
          : 'Connection status does not prove token permissions, actual records, ingestion completeness or model disclosure rights.') +
        (inventory.truncated || inventory.connections.length > 12
          ? '\n' +
            (input.locale === 'ru'
              ? 'Список сокращён; полный технический каталог доступен через Core API.'
              : 'List shortened; the full technical catalog is available via the Core API.')
          : '')
    }
    // Show *actual stored* canonical coverage alongside connected status for authorized
    // owner/analyst requests. Permission to see source names alone does not grant
    // access to record counts or raw provider data. No LLM call or AI quota is needed.
    const mayReadCoverage = canReadSourceCoverage(input.actorRole)
    // A capability inventory is metadata-only: do not load all canonical
    // records (and their identifiers) just to list every integration.
    // Use records.aggregate for SQL-only, time-bounded stored-row counts.
    if (mayReadCoverage && connections.length > 0 && !inventoryQuestion) {
      try {
        const ids = connections
          .filter(
            (source) =>
              source.workspaceId === input.repo.workspaceId &&
              source.health.status !== 'disconnected',
          )
          .sort((a, b) => a.id.localeCompare(b.id))
          .slice(0, MAX_SOURCES_IN_PROMPT)
          .map((source) => source.id)
        const groups = ids.length ? await input.repo.aggregateStoredCanonicalRows(ids) : []
        const allFacts = sourceCoverageFactsFromCounts(input.repo.workspaceId, connections, groups)
        const factLines = allFacts.slice(3, 15)
        const truncated =
          allFacts.length > 15
            ? input.locale === 'ru'
              ? 'Остальные источники: откройте раздел «Источники».'
              : 'For additional sources, open Connections.'
            : ''
        const escape = (value: string) =>
          value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
        telegramHtml +=
          '\n\n' +
          (input.locale === 'ru'
            ? '<b>Фактически сохранённые записи AERA (не полнота данных у провайдера)</b>'
            : '<b>Records stored by AERA (not verified provider completeness)</b>') +
          '\n' +
          factLines.map(escape).join('\n') +
          (truncated ? '\n' + truncated : '')
      } catch {
        telegramHtml +=
          '\n\n' +
          (input.locale === 'ru'
            ? 'Проверка сохранённых записей сейчас недоступна; статус подключения не доказывает полноту данных.'
            : 'Stored-record verification is unavailable; connected status does not imply complete data.')
      }
    }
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
        context: emptyContext(),
      },
    }
  }

  const requestedDays = intent && intent.kind !== 'sources' ? intent.days : 7
  const { analysis, days } = await windowAnalysis(input.repo, input.at, requestedDays)

  if (bind.briefId && bind.briefId !== FIRST_REVENUE_BRIEF_ID)
    return { state: 'not-found', code: 'BRIEF_NOT_FOUND' }

  const insight = bind.insightId
    ? analysis.insights.find(
        (candidate) =>
          candidate.id === bind.insightId || insightFingerprint(candidate) === bind.insightId,
      )
    : undefined
  if (bind.insightId && !insight) return { state: 'not-found', code: 'INSIGHT_NOT_FOUND' }

  if (!input.aiRequests) return { state: 'meter-unavailable' }
  const quota = await input.aiRequests.consume(input.repo.workspaceId, input.at)
  if (!quota.allowed)
    return {
      state: 'limit',
      usage: quota.usage,
      telegramHtml: aiLimitReached(quota.usage, input.locale),
    }

  const requestedKeys = [...(bind.metricKeys ?? []), ...(bind.evidenceKeys ?? [])].filter(
    isMetricKey,
  )
  const insightKeys = (insight?.evidence ?? []).map((item) => item.metricKey).filter(isMetricKey)
  const metricKeys = [...new Set([...requestedKeys, ...insightKeys])]
  const evidence = coreEvidence(analysis, metricKeys)
  const context: AskAeraBoundContextDto = {
    briefId: bind.briefId === FIRST_REVENUE_BRIEF_ID ? FIRST_REVENUE_BRIEF_ID : null,
    insightId: insight?.id ?? null,
    metricKeys,
    evidence,
  }

  let kind: AskAeraResponseDto['kind'] = intent?.kind === 'changes' ? 'changes' : 'metric'
  let telegramHtml: string
  let investigation: RevenueInvestigationDto | undefined
  let blocks: AskBlockDto[] = []
  let followUps: string[] = []
  const askedDays = intent && intent.kind !== 'sources' ? intent.days : days
  const metricCards = (keys: readonly MetricKey[]): AskBlockDto[] => {
    const cards = keys.map((key) => metricBlock(analysis, key, days, input.locale))
    const caveats = caveatsBlock(
      [],
      [
        ...trustLimitations(
          keys.map((key) => analysis.current.metrics[key]),
          input.locale,
        ),
        ...[historyLimitation(askedDays, days, input.locale)].filter(
          (item): item is string => item !== null,
        ),
      ],
    )
    return [...cards, ...(caveats ? [caveats] : [])]
  }
  if (intent?.kind === 'investigation' && !structured) {
    kind = 'changes'
    investigation = investigateRevenue(analysis, {
      sources:
        input.actorRole && workspaceRoleHasPermission(input.actorRole, 'integrations.read')
          ? sourceDtos(analysis.connections)
          : [],
    })
    telegramHtml = investigationText(investigation, days, input.locale)
    blocks = investigationBlocks(investigation, days, input.locale)
    followUps = followUpsFor('why', 'money', input.locale)
  } else if (insight) {
    kind = 'insight'
    telegramHtml = answerBoundInsight(analysis, insight, input.locale)
  } else if (bind.briefId === FIRST_REVENUE_BRIEF_ID) {
    kind = 'brief'
    telegramHtml = answerChanges(analysis, days, input.locale)
  } else if (requestedKeys.length > 0) {
    kind = 'metric'
    telegramHtml = answerBoundMetrics(analysis, requestedKeys, days, input.locale)
    blocks = metricCards(requestedKeys)
  } else if (intent?.kind === 'changes') {
    telegramHtml = answerChanges(analysis, days, input.locale)
  } else if (intent?.kind === 'metric') {
    telegramHtml = answerMetric(analysis, intent, days, input.locale)
    const key: MetricKey = intent.metric === 'revenue' ? 'verified_paid_revenue' : intent.metric
    // «Выручка» is paid money; won-deal value is a separate card, never summed with it.
    const extra: MetricKey[] =
      intent.metric === 'revenue' &&
      analysis.current.metrics[key].value === null &&
      analysis.current.metrics.committed_revenue.value !== null
        ? ['committed_revenue']
        : []
    blocks = metricCards([key, ...extra])
    followUps = followUpsFor('number', key.includes('revenue') ? 'money' : 'deals', input.locale)
  } else {
    telegramHtml = questionHelp(input.locale)
    kind = 'help'
  }

  if (input.actorId) {
    await recordValueEvent(input.repo, {
      actorId: input.actorId,
      kind: 'ASK_AERA',
      targetType: 'ask_aera',
      targetId: input.repo.workspaceId,
      at: input.at,
      details: {
        recognized: kind !== 'help',
        askKind: kind,
        ...(context.briefId ? { briefId: context.briefId } : {}),
        ...(context.insightId ? { insightId: context.insightId } : {}),
      },
    })
  }

  return {
    state: 'answered',
    telegramHtml,
    response: {
      workspaceId: input.repo.workspaceId,
      recognized: kind !== 'help',
      kind,
      answer: telegramHtmlToPlainText(telegramHtml),
      periodDays: days,
      sources:
        input.actorRole && workspaceRoleHasPermission(input.actorRole, 'integrations.read')
          ? sourceDtos(analysis.connections)
          : [],
      aiRequests: quota.usage,
      context,
      ...(investigation ? { investigation } : {}),
      ...(blocks.length ? { blocks } : {}),
      ...(followUps.length ? { followUps } : {}),
    },
  }
}

export const OPEN_QUESTION_DAYS = 30

/** Stock / reorder questions: answered from the product facts, not a revenue metric. */
export function stockQuestion(message: string): boolean {
  return /(?:остат|на\s+склад|заканчива|закончит|законч|запас|дозаказ|закуп|дефицит|залежал|неликвид|in\s+stock|out\s+of\s+stock|inventory|reorder)/iu.test(
    message,
  )
}

/**
 * Verified Core facts for a free-form question: labelled metrics for the last 30 days against the
 * previous 30, top signals and connected sources. The model may only quote these.
 */
export async function openQuestionFacts(input: {
  repo: WorkspaceRepository
  at: Date
  locale: AskAeraLocale
  /** The caller's authenticated workspace role; no source row inventory without both grants. */
  actorRole?: WorkspaceRole
  /** The question itself: selects record/product facts it names. */
  question?: string
  /** Owner-granted MoySklad archive reader for catalog, stock and per-item sales. */
  productReader?: AskProductFactsReader
  /**
   * Aera's own CRM: deals and clients kept in the cabinet. Read only through the actor's record
   * scope (`accessPolicies` + `actorId`); without both, no CRM records reach the facts.
   */
  crmReader?: AskCrmReader
  accessPolicies?: AccessPolicyStore
  /** The asking member; the CRM record scope is resolved for this user. */
  actorId?: string
  ownerName?: (userId: string) => Promise<string | null>
}): Promise<{ facts: string; periodDays: number; sources: AskAeraSourceDto[] }> {
  const { analysis, days } = await windowAnalysis(input.repo, input.at, OPEN_QUESTION_DAYS)
  const lines = [`Period: last ${days} days compared with the previous ${days} days.`]
  for (const key of Object.keys(METRIC_LABELS)) {
    if (!isMetricKey(key)) continue
    const current = analysis.current.metrics[key]
    const previous = analysis.comparison.metrics[key]
    if (!current) continue
    lines.push(
      `${metricLabel(key, input.locale)}: ${formatValue(current, input.locale)} (previous period: ${previous ? formatValue(previous, input.locale) : '—'})`,
    )
  }
  // Server-calculated metrics first. Record-level facts follow below, only for members
  // whose role can already read those records (user decision 11.11.2026).
  const mayInspectSources =
    input.actorRole !== undefined &&
    workspaceRoleHasPermission(input.actorRole, 'integrations.read')
  const sources = mayInspectSources ? sourceDtos(analysis.connections) : []
  if (canReadSourceCoverage(input.actorRole)) {
    try {
      const records = await input.repo.listRecords()
      const traffic = siteTrafficForPeriod(analysis.connections, records, analysis.current.period)
      if (traffic.connection && traffic.visits !== null) {
        const pageViews = traffic.records.reduce(
          (sum, record) => sum + (record.attributes.views ?? 0),
          0,
        )
        lines.push(
          `Reported site visits in period: ${traffic.visits}; page views: ${pageViews}.`,
          'Unique visitors for the full period cannot be inferred from daily counts.',
          'The selected analytics source and source-level traffic labels are not shared with the model.',
        )
      }
    } catch {
      // A failed traffic lookup cannot widen the model's data boundary.
      lines.push('Reported website traffic: unavailable.')
    }
  }
  // User decision 11.11.2026: the cabinet's own records (deals, clients, orders,
  // payments, products, stock, per-item sales) may be sent to the model, but only to a
  // member whose role already lets them see these records in the cabinet.
  const mayReadRecords =
    canReadSourceCoverage(input.actorRole) &&
    input.actorRole !== undefined &&
    workspaceRoleHasPermission(input.actorRole, 'records.read')
  if (mayReadRecords) {
    const question = input.question ?? ''
    try {
      const connections = (await input.repo.listConnections()).filter(
        (connection) => connection.workspaceId === input.repo.workspaceId,
      )
      lines.push(
        'Connected sources: ' +
          (connections
            .map((connection) => `${connection.displayName} (${connection.health.status})`)
            .join(', ') || 'none') +
          '.',
      )
      const records = await input.repo.listRecords()
      lines.push(recordFactsText({ records, connections, question, at: input.at }))
      if (input.crmReader) {
        try {
          const crm =
            input.accessPolicies && input.actorId && input.actorRole
              ? await askModelCrmReader({
                  reader: input.crmReader,
                  policies: input.accessPolicies,
                  workspaceId: input.repo.workspaceId,
                  actorId: input.actorId,
                  role: input.actorRole,
                })
              : null
          const workspace = await input.repo.getWorkspace()
          lines.push(
            crm === null
              ? "Aera CRM facts: not available with this member's record access."
              : await crmFactsText({
                  reader: crm,
                  workspaceId: input.repo.workspaceId,
                  currency: workspace.baseCurrency,
                  question,
                  at: input.at,
                  ...(input.ownerName ? { ownerName: input.ownerName } : {}),
                }),
          )
        } catch (error) {
          console.error(
            '[ask-aera] crm facts failed:',
            error instanceof Error ? error.message : error,
          )
          lines.push('Aera CRM facts: temporarily unavailable.')
        }
      }
      const moysklad = connections.filter(isConnectedMoysklad)
      if (input.productReader && moysklad.length > 0) {
        for (const source of moysklad.slice(0, 2)) {
          try {
            const facts = await loadProductFacts({
              reader: input.productReader,
              workspaceId: input.repo.workspaceId,
              connectionId: source.id,
              at: input.at,
            })
            // Counts only (no names) so a missing product answer can be traced in the logs.
            console.info(
              '[ask-aera] product facts:',
              JSON.stringify({
                cards: facts.cards.length,
                stock: facts.stock?.length ?? null,
                lines: facts.lines.length,
                withoutLines: facts.documentsWithoutLines,
                missing: facts.missing,
              }),
            )
            const text = productFactsText(facts, question, input.at)
            // A product question gets the product block first, so it is not lost after
            // the long deal and client lists.
            if (productQuestion(question)) lines.splice(1, 0, text)
            else lines.push(text)
          } catch (error) {
            console.error(
              '[ask-aera] product facts failed:',
              error instanceof Error ? error.message : error,
            )
            lines.push('MoySklad product facts: temporarily unavailable.')
          }
        }
      } else if (moysklad.length > 0 && !input.productReader && productQuestion(question)) {
        lines.push(
          'MoySklad products, stock and per-item sales: the archive reader is off on this server.',
        )
      }
    } catch (error) {
      console.error(
        '[ask-aera] record facts failed:',
        error instanceof Error ? error.message : error,
      )
      lines.push('Record-level facts: temporarily unavailable.')
    }
  } else
    lines.push(
      mayInspectSources
        ? `Connected sources count: ${sources.length}.`
        : 'Connected source identities: restricted by workspace permissions.',
    )
  return { facts: lines.join('\n'), periodDays: days, sources }
}
