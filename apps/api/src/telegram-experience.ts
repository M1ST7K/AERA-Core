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
        { text: 'Подключения', web_app: { url: appUrl(config, 'sources') } },
        { text: 'Уведомления', web_app: { url: appUrl(config, 'settings') } },
      ],
      [
        { text: 'Тарифы', callback_data: 'experience:billing' },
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
  '<b>Тарифы AERA</b>\n\n' +
  'START — <b>2 990 ₽/мес</b>\n' +
  'BUSINESS — <b>6 990 ₽/мес</b>\n' +
  'PRO — <b>14 990 ₽/мес</b>\n\n' +
  '7 дней бесплатно. Отсчёт начинается, когда AERA получит первые данные из CRM.\n\n' +
  'Оплатить или сменить тариф пока можно через поддержку — напишите нам.'

const MENU_TEXT = '<b>Разделы AERA</b>'

const welcomeText = (name?: string) =>
  `<b>${name ? `Здравствуйте, ${escapeHtml(name)}.` : 'Здравствуйте.'}</b>\n\n` +
  'AERA следит за продажами в вашей CRM. Раз в день пришлём короткую сводку, а если что-то ' +
  'резко изменится — напишем сразу.\n\n' +
  'Чтобы начать, откройте AERA кнопкой ниже и войдите в аккаунт. Потом можно спрашивать обычным ' +
  'сообщением, например: «сколько сделок за месяц».'

const sectionCopy: Record<string, { title: string; body: string; label: string; tab?: string }> = {
  app: {
    title: 'AERA',
    body: 'Все показатели, изменения и настройки в одном месте.',
    label: 'Открыть AERA',
  },
  overview: {
    title: 'Показатели',
    body: 'Главные цифры за период, их изменение и состояние данных.',
    label: 'Открыть показатели',
    tab: 'overview',
  },
  insights: {
    title: 'Изменения',
    body: 'Что заметно изменилось в продажах и где стоит присмотреться.',
    label: 'Открыть изменения',
    tab: 'insights',
  },
  sources: {
    title: 'Подключения',
    body: 'CRM и другие системы: когда обновлялись данные и всё ли работает.',
    label: 'Открыть подключения',
    tab: 'sources',
  },
  support: {
    title: 'Поддержка',
    body: 'Напишите нам — ответ придёт сюда, в Telegram.',
    label: 'Написать в поддержку',
    tab: 'support',
  },
  settings: {
    title: 'Уведомления',
    body: 'Ежедневная сводка и срочные сообщения: что присылать в этот чат.',
    label: 'Открыть уведомления',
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
        '<b>Подключения</b>\n\nCRM и другие системы: когда обновлялись данные и всё ли работает.',
        backKeyboard(config, 'Открыть подключения', 'sources'),
      )
      return c.json({ ok: true })
    }

    if (command === '/settings') {
      await bot.sendMessage(
        message.chat.id,
        '<b>Уведомления</b>\n\nЕжедневная сводка и срочные сообщения: что присылать в этот чат.',
        backKeyboard(config, 'Открыть уведомления', 'settings'),
      )
      return c.json({ ok: true })
    }

    return next()
  })
}

/** Shown on the empty chat screen before /start (up to 512 characters). */
export const DESCRIPTION =
  'AERA следит за продажами в вашей CRM и пишет сюда, когда что-то меняется: заявок стало ' +
  'меньше, упала конверсия, вырос процент отмен. Раз в день — короткая сводка с главными ' +
  'цифрами. Вопросы можно задавать обычными сообщениями: «сколько сделок за месяц?»'
/** Bot profile and share card (up to 120 characters). */
export const SHORT_DESCRIPTION = 'Следит за продажами в CRM и пишет, когда что-то меняется'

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
        { command: 'menu', description: 'Все разделы' },
        { command: 'payment', description: 'Тарифы и оплата' },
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
