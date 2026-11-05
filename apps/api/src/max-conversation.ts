import type { MaxStore } from '@aera/db'
import type { AiRequestMeter, DeliveryResult } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { answerWorkspaceQuestion } from './ask-aera'

type MaxUser = { user_id?: unknown; is_bot?: unknown }

export type MaxIncomingMessage = {
  sender?: MaxUser
  recipient?: { chat_id?: unknown; chat_type?: unknown }
  body?: { mid?: unknown; text?: unknown } | null
} | null | undefined

export type MaxConversationDeps = {
  store: MaxStore
  tenants: TenantStore
  aiRequests?: AiRequestMeter
  isFrozen?: (workspaceId: string) => Promise<boolean>
  sendText?: (chatId: string, text: string) => Promise<DeliveryResult>
  now: () => Date
}

function numericId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value)) return value
  return null
}

function stripHtml(value: string): string {
  return value
    .replace(/<\/?(?:b|i)>/g, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

const messages = {
  ru: {
    link: 'Здравствуйте! Чтобы получать данные своей компании, войдите в AERA и подключите MAX в настройках уведомлений. Доступ к данным без привязки закрыт.',
    help: 'AERA в MAX\n\n/status — статус подключения\n/sources — подключённые системы\n/summary — что изменилось за неделю\n\nТакже можно спросить: «Сколько сделок за месяц?», «Какая выручка?» или «Что с конверсией?».',
    status: 'MAX подключён к вашей рабочей области AERA. Уведомления и вопросы о показателях доступны.',
    unavailable: 'Не могу получить данные рабочей области. Проверьте доступ к AERA.',
    error: 'Не удалось получить ответ AERA. Попробуйте позже.',
    limit: 'Сообщение слишком длинное. Пожалуйста, отправьте вопрос до 500 символов.',
  },
  en: {
    link: 'Hello! Sign in to AERA and link MAX in notification settings to access your workspace. Company data is never shown before linking.',
    help: 'AERA in MAX\n\n/status — connection status\n/sources — connected sources\n/summary — what changed this week\n\nYou can also ask about revenue, deals, conversion and other business metrics.',
    status: 'MAX is linked to your AERA workspace. Notifications and metric questions are available.',
    unavailable: 'Workspace data is unavailable. Please check your AERA access.',
    error: 'AERA could not answer right now. Please try again later.',
    limit: 'Your message is too long. Please send up to 500 characters.',
  },
} as const

/** Only one-to-one verified MAX dialogs may read workspace analytics. */
export async function handleMaxIncomingMessage(
  message: MaxIncomingMessage,
  deps: MaxConversationDeps,
): Promise<'ignored' | 'handled' | 'retryable'> {
  if (!message || message.sender?.is_bot === true || message.recipient?.chat_type !== 'dialog') {
    return 'ignored'
  }
  const sender = numericId(message.sender?.user_id)
  const chatId = numericId(message.recipient.chat_id)
  const raw = message.body?.text
  if (!sender || !chatId || typeof raw !== 'string' || !raw.trim()) return 'ignored'
  if (!deps.sendText) return 'retryable'
  const account = await deps.store.getAccount(sender)
  const lang = account?.language ?? 'ru'
  const copy = messages[lang]
  const respond = async (text: string): Promise<'handled' | 'retryable'> => {
    const result = await deps.sendText!(chatId, text.slice(0, 4_000))
    return result.kind === 'retryable' ? 'retryable' : 'handled'
  }
  if (!account || account.stoppedAt || account.chatId !== chatId) return respond(copy.link)
  const membership = (await deps.tenants.listMemberships(account.userId)).some(
    (item) => item.workspaceId === account.workspaceId && item.status === 'active',
  )
  if (!membership) return respond(copy.unavailable)
  const repo = await deps.tenants.forWorkspace(account.workspaceId)
  const workspace = await repo.getWorkspace()
  if ((workspace.status ?? 'active') !== 'active') return respond(copy.unavailable)
  const question = raw.trim()
  const command = question.split(/\s+/u)[0]?.toLowerCase()
  if (command === '/help' || command === '/start') return respond(copy.help)
  if (command === '/status') return respond(copy.status)
  if (question.length > 500) return respond(copy.limit)
  const prompt =
    command === '/sources'
      ? lang === 'ru'
        ? 'подключенные системы'
        : 'connected sources'
      : command === '/summary'
        ? lang === 'ru'
          ? 'что изменилось за неделю'
          : 'what changed this week'
        : command === '/ask'
          ? question.replace(/^\/ask\s*/i, '')
          : question
  if (!prompt) return respond(copy.help)
  try {
    const result = await answerWorkspaceQuestion({
      repo,
      message: prompt,
      locale: lang,
      at: deps.now(),
      ...(deps.aiRequests ? { aiRequests: deps.aiRequests } : {}),
      ...(deps.isFrozen ? { frozen: await deps.isFrozen(account.workspaceId) } : {}),
      actorId: account.userId,
    })
    const reply =
      result.state === 'answered'
        ? result.response.answer
        : result.state === 'frozen' || result.state === 'limit'
          ? stripHtml(result.telegramHtml)
          : copy.error
    return respond(reply)
  } catch {
    return respond(copy.error)
  }
}
