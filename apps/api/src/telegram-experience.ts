import { timingSafeEqual } from 'node:crypto'
import type { ApiApp } from './app'
import type { TelegramRuntimeConfig } from './telegram'
import { escapeHtml } from './telegram-text'

type InlineButton = {
  text: string
  callback_data?: string
  web_app?: { url: string }
}

type InlineKeyboard = { inline_keyboard: InlineButton[][] }
type ReplyButton = { text: string; web_app?: { url: string } }
type ReplyKeyboard = {
  keyboard: ReplyButton[][]
  resize_keyboard: true
  is_persistent: true
  input_field_placeholder: string
}
type ReplyMarkup = InlineKeyboard | ReplyKeyboard

type TelegramUpdate = {
  message?: {
    message_id?: number
    chat?: { id?: number; type?: string }
    from?: { first_name?: string }
    text?: string
  }
  callback_query?: {
    id?: string
    data?: string
    message?: { message_id?: number; chat?: { id?: number } }
  }
}

const APP_PATH = '/v1/telegram/app'

const appUrl = (config: TelegramRuntimeConfig, tab?: string) =>
  `${config.publicBaseUrl}${APP_PATH}${tab ? `?tab=${encodeURIComponent(tab)}` : ''}`

function secureEqual(actual: string, expected: string): boolean {
  if (actual.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
}

class TelegramApi {
  constructor(private readonly token: string) {}

  async call<T = unknown>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
    const response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    })
    const body = (await response.json()) as { ok: boolean; result?: T; description?: string }
    if (!response.ok || !body.ok)
      throw new Error(`Telegram ${method}: ${body.description ?? response.status}`)
    return body.result as T
  }

  sendMessage(chatId: string | number, text: string, replyMarkup?: ReplyMarkup) {
    return this.call('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    })
  }

  async deleteMessage(chatId: string | number, messageId?: number) {
    if (!messageId) return
    await this.call('deleteMessage', { chat_id: chatId, message_id: messageId })
  }
}

/** Text of the reply-keyboard buttons that the main handler answers in the chat. */
export const SUMMARY_BUTTON = 'Сводка'
export const CHANGES_BUTTON = 'Что изменилось'

/** Four quiet buttons under the input field; everything else lives in the app. */
function persistentMenu(config: TelegramRuntimeConfig): ReplyKeyboard {
  return {
    keyboard: [
      [{ text: SUMMARY_BUTTON }, { text: CHANGES_BUTTON }],
      [
        { text: 'Открыть AERA', web_app: { url: appUrl(config) } },
        { text: 'Поддержка', web_app: { url: appUrl(config, 'support') } },
      ],
    ],
    resize_keyboard: true,
    is_persistent: true,
    input_field_placeholder: 'Спросите про выручку, сделки или конверсию',
  }
}

/** Every section opens the app directly: one tap, no intermediate messages. */
export function telegramProductMenu(config: TelegramRuntimeConfig): InlineKeyboard {
  return {
    inline_keyboard: [
      [{ text: 'Открыть AERA', web_app: { url: appUrl(config) } }],
      [
        { text: 'Показатели', web_app: { url: appUrl(config, 'overview') } },
        { text: 'Изменения', web_app: { url: appUrl(config, 'insights') } },
      ],
      [
        { text: 'Источники', web_app: { url: appUrl(config, 'sources') } },
        { text: 'Уведомления', web_app: { url: appUrl(config, 'settings') } },
      ],
      [
        { text: 'Тариф', callback_data: 'experience:billing' },
        { text: 'Поддержка', web_app: { url: appUrl(config, 'support') } },
      ],
    ],
  }
}

function backKeyboard(config: TelegramRuntimeConfig, label: string, tab?: string): InlineKeyboard {
  return {
    inline_keyboard: [
      [{ text: label, web_app: { url: appUrl(config, tab) } }],
      [{ text: 'Все разделы', callback_data: 'experience:menu' }],
    ],
  }
}

function billingKeyboard(config: TelegramRuntimeConfig): InlineKeyboard {
  return {
    inline_keyboard: [
      [{ text: 'Задать вопрос об оплате', web_app: { url: appUrl(config, 'support') } }],
      [{ text: 'Все разделы', callback_data: 'experience:menu' }],
    ],
  }
}

export const telegramBillingText =
  '<b>Тариф и оплата AERA</b>\n\n' +
  'START — <b>2 990 ₽/мес</b>\n' +
  'BUSINESS — <b>6 990 ₽/мес</b>\n' +
  'PRO — <b>14 990 ₽/мес</b>\n\n' +
  'Пробный период — 7 дней после активации первой интеграции.\n\n' +
  'Пока управление оплатой и сменой тарифа доступно через поддержку AERA.'

const MENU_TEXT = '<b>Разделы AERA</b>'

const welcomeText = (name?: string) =>
  `<b>${name ? `Здравствуйте, ${escapeHtml(name)}.` : 'Здравствуйте.'}</b>\n\n` +
  'Каждое утро AERA присылает сводку: что изменилось в бизнесе и насколько можно доверять цифрам. ' +
  'Если что-то пойдёт не так, сообщим в течение дня.\n\n' +
  'Спросите текстом — например, «сколько сделок за месяц» — или откройте приложение.'

const sectionCopy: Record<string, { title: string; body: string; label: string; tab?: string }> = {
  app: {
    title: 'AERA',
    body: 'Откройте рабочее пространство AERA со всеми показателями и действиями.',
    label: 'Открыть AERA',
  },
  overview: {
    title: 'Аналитика',
    body: 'Ключевые KPI, динамика бизнеса и состояние данных.',
    label: 'Открыть аналитику',
    tab: 'overview',
  },
  insights: {
    title: 'Инсайты',
    body: 'Сигналы AERA о важных изменениях и точках внимания.',
    label: 'Открыть инсайты',
    tab: 'insights',
  },
  sources: {
    title: 'Интеграции',
    body: 'CRM и другие источники, синхронизация и состояние подключений.',
    label: 'Открыть интеграции',
    tab: 'sources',
  },
  support: {
    title: 'Поддержка',
    body: 'Напишите команде AERA — обращения и ответы сохраняются в Mini App.',
    label: 'Открыть поддержку',
    tab: 'support',
  },
  settings: {
    title: 'Настройки',
    body: 'Уведомления, дайджесты и критичные сигналы Telegram.',
    label: 'Открыть настройки',
    tab: 'settings',
  },
}

export function registerTelegramExperience(app: ApiApp, config: TelegramRuntimeConfig) {
  const bot = new TelegramApi(config.botToken)

  app.use('/telegram/webhook', async (c, next) => {
    const secret = c.req.header('x-telegram-bot-api-secret-token') ?? ''
    if (!secureEqual(secret, config.webhookSecret)) return next()

    const update = (await c.req.raw
      .clone()
      .json()
      .catch(() => null)) as TelegramUpdate | null
    if (!update) return next()

    const callback = update.callback_query
    // Only this menu's own buttons are handled here; summaries, answers and their buttons belong
    // to the main handler and are never deleted.
    if (callback?.id && callback.message?.chat?.id && callback.data?.startsWith('experience:')) {
      const chatId = callback.message.chat.id
      await bot.call('answerCallbackQuery', { callback_query_id: callback.id })
      await bot.deleteMessage(chatId, callback.message.message_id).catch(() => undefined)

      if (callback.data === 'experience:billing') {
        await bot.sendMessage(chatId, telegramBillingText, billingKeyboard(config))
        return c.json({ ok: true })
      }
      if (callback.data === 'experience:menu') {
        await bot.sendMessage(chatId, MENU_TEXT, telegramProductMenu(config))
        return c.json({ ok: true })
      }
      if (callback.data?.startsWith('experience:open:')) {
        const key = callback.data.slice('experience:open:'.length)
        const section = sectionCopy[key]
        if (section) {
          await bot.sendMessage(
            chatId,
            `<b>${section.title}</b>\n\n${section.body}`,
            backKeyboard(config, section.label, section.tab),
          )
          return c.json({ ok: true })
        }
      }
      return c.json({ ok: true })
    }

    const message = update.message
    if (!message?.chat?.id || message.chat.type !== 'private') return next()
    const text = message.text?.trim() ?? ''
    const command = text.split(/\s+/, 1)[0]?.split('@')[0]?.toLowerCase()

    if (command === '/start' || command === '/app') {
      await bot.sendMessage(
        message.chat.id,
        welcomeText(message.from?.first_name),
        persistentMenu(config),
      )
      return c.json({ ok: true })
    }

    // '☰ Меню' is the button of the previous keyboard, still shown to users until /start.
    if (command === '/menu' || text === '☰ Меню') {
      if (text === '☰ Меню')
        await bot.deleteMessage(message.chat.id, message.message_id).catch(() => undefined)
      await bot.sendMessage(message.chat.id, MENU_TEXT, telegramProductMenu(config))
      return c.json({ ok: true })
    }

    if (command === '/payment' || command === '/pricing' || text === '💳 Оплата') {
      if (text === '💳 Оплата')
        await bot.deleteMessage(message.chat.id, message.message_id).catch(() => undefined)
      await bot.sendMessage(message.chat.id, telegramBillingText, billingKeyboard(config))
      return c.json({ ok: true })
    }

    if (command === '/integrations') {
      await bot.sendMessage(
        message.chat.id,
        '<b>Интеграции AERA</b>\n\nПодключайте CRM и другие источники, следите за синхронизацией и состоянием данных.',
        backKeyboard(config, 'Открыть интеграции', 'sources'),
      )
      return c.json({ ok: true })
    }

    if (command === '/settings') {
      await bot.sendMessage(
        message.chat.id,
        '<b>Настройки AERA</b>\n\nУведомления, дайджесты и критичные сигналы.',
        backKeyboard(config, 'Открыть настройки', 'settings'),
      )
      return c.json({ ok: true })
    }

    return next()
  })
}

const DESCRIPTION =
  'AERA следит за показателями вашей CRM и каждое утро присылает сводку: что изменилось, где ' +
  'искать причину и насколько можно доверять цифрам. Вопросы можно задавать обычным текстом.'
const SHORT_DESCRIPTION = 'Сводка изменений в бизнесе каждое утро'

export async function configureTelegramExperience(config: TelegramRuntimeConfig) {
  const bot = new TelegramApi(config.botToken)
  await Promise.all([
    bot.call('setMyName', { name: 'AERA' }),
    bot.call('setMyDescription', { description: DESCRIPTION, language_code: 'ru' }),
    bot.call('setMyShortDescription', {
      short_description: SHORT_DESCRIPTION,
      language_code: 'ru',
    }),
    bot.call('setMyCommands', {
      commands: [
        { command: 'summary', description: 'Сводка за 7 дней' },
        { command: 'menu', description: 'Разделы AERA' },
        { command: 'payment', description: 'Тариф' },
        { command: 'support', description: 'Поддержка' },
        { command: 'start', description: 'Начать заново' },
      ],
    }),
    bot.call('setChatMenuButton', {
      menu_button: { type: 'web_app', text: 'AERA', web_app: { url: appUrl(config) } },
    }),
    // Without language_code the texts apply to every interface language without its own.
    bot.call('setMyDescription', { description: DESCRIPTION }),
    bot.call('setMyShortDescription', { short_description: SHORT_DESCRIPTION }),
  ])
}
