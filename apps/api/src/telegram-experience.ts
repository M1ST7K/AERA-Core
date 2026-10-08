import { timingSafeEqual } from 'node:crypto'
import type { ApiApp } from './app'
import type { TelegramRuntimeConfig } from './telegram'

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

function persistentMenu(config: TelegramRuntimeConfig): ReplyKeyboard {
  return {
    keyboard: [
      [
        { text: '🚀 AERA', web_app: { url: appUrl(config) } },
        { text: '📊 Аналитика', web_app: { url: appUrl(config, 'overview') } },
      ],
      [
        { text: '💡 Инсайты', web_app: { url: appUrl(config, 'insights') } },
        { text: '💳 Оплата' },
      ],
      [
        { text: '🔌 Интеграции', web_app: { url: appUrl(config, 'sources') } },
        { text: '🆘 Поддержка', web_app: { url: appUrl(config, 'support') } },
      ],
      [
        { text: '⚙️ Настройки', web_app: { url: appUrl(config, 'settings') } },
        { text: '☰ Меню' },
      ],
    ],
    resize_keyboard: true,
    is_persistent: true,
    input_field_placeholder: 'AERA — выберите раздел',
  }
}

export function telegramProductMenu(_config: TelegramRuntimeConfig): InlineKeyboard {
  return {
    inline_keyboard: [
      [{ text: '🚀 Открыть AERA', callback_data: 'experience:open:app' }],
      [
        { text: '📊 Аналитика', callback_data: 'experience:open:overview' },
        { text: '💡 Инсайты', callback_data: 'experience:open:insights' },
      ],
      [
        { text: '💳 Тариф и оплата', callback_data: 'experience:billing' },
        { text: '🔌 Интеграции', callback_data: 'experience:open:sources' },
      ],
      [
        { text: '🆘 Поддержка', callback_data: 'experience:open:support' },
        { text: '⚙️ Настройки', callback_data: 'experience:open:settings' },
      ],
    ],
  }
}

function backKeyboard(config: TelegramRuntimeConfig, label: string, tab?: string): InlineKeyboard {
  return {
    inline_keyboard: [
      [{ text: label, web_app: { url: appUrl(config, tab) } }],
      [{ text: '← Главное меню', callback_data: 'experience:menu' }],
    ],
  }
}

function billingKeyboard(config: TelegramRuntimeConfig): InlineKeyboard {
  return {
    inline_keyboard: [
      [{ text: '💬 Вопрос по оплате', web_app: { url: appUrl(config, 'support') } }],
      [{ text: '← Главное меню', callback_data: 'experience:menu' }],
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

const welcomeText = (name?: string) =>
  `<b>${name ? `${name}, ` : ''}AERA на связи.</b>\n\n` +
  'Основное меню закреплено под строкой ввода. Быстрые разделы также доступны ниже.'

const sectionCopy: Record<string, { title: string; body: string; label: string; tab?: string }> = {
  app: {
    title: 'AERA',
    body: 'Откройте рабочее пространство AERA со всеми показателями и действиями.',
    label: '🚀 Открыть AERA',
  },
  overview: {
    title: 'Аналитика',
    body: 'Ключевые KPI, динамика бизнеса и состояние данных.',
    label: '📊 Открыть аналитику',
    tab: 'overview',
  },
  insights: {
    title: 'Инсайты',
    body: 'Сигналы AERA о важных изменениях и точках внимания.',
    label: '💡 Открыть инсайты',
    tab: 'insights',
  },
  sources: {
    title: 'Интеграции',
    body: 'CRM и другие источники, синхронизация и состояние подключений.',
    label: '🔌 Открыть интеграции',
    tab: 'sources',
  },
  support: {
    title: 'Поддержка',
    body: 'Напишите команде AERA — обращения и ответы сохраняются в Mini App.',
    label: '🆘 Открыть поддержку',
    tab: 'support',
  },
  settings: {
    title: 'Настройки',
    body: 'Уведомления, дайджесты и критичные сигналы Telegram.',
    label: '⚙️ Открыть настройки',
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
    if (callback?.id && callback.message?.chat?.id) {
      const chatId = callback.message.chat.id
      await bot.call('answerCallbackQuery', { callback_query_id: callback.id })
      await bot.deleteMessage(chatId, callback.message.message_id).catch(() => undefined)

      if (callback.data === 'experience:billing') {
        await bot.sendMessage(chatId, telegramBillingText, billingKeyboard(config))
        return c.json({ ok: true })
      }
      if (callback.data === 'experience:menu') {
        await bot.sendMessage(
          chatId,
          '<b>Главное меню AERA</b>\n\nВыберите нужный раздел.',
          telegramProductMenu(config),
        )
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
    }

    const message = update.message
    if (!message?.chat?.id || message.chat.type !== 'private') return next()
    const text = message.text?.trim() ?? ''
    const command = text.split(/\s+/, 1)[0]?.split('@')[0]?.toLowerCase()

    if (command === '/start' || command === '/menu' || command === '/app' || text === '☰ Меню') {
      if (text === '☰ Меню')
        await bot.deleteMessage(message.chat.id, message.message_id).catch(() => undefined)
      await bot.sendMessage(message.chat.id, welcomeText(message.from?.first_name), persistentMenu(config))
      await bot.sendMessage(
        message.chat.id,
        '<b>Главное меню AERA</b>\n\nВыберите нужный раздел.',
        telegramProductMenu(config),
      )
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
        backKeyboard(config, '🔌 Открыть интеграции', 'sources'),
      )
      return c.json({ ok: true })
    }

    if (command === '/settings') {
      await bot.sendMessage(
        message.chat.id,
        '<b>Настройки AERA</b>\n\nУведомления, дайджесты и критичные сигналы.',
        backKeyboard(config, '⚙️ Открыть настройки', 'settings'),
      )
      return c.json({ ok: true })
    }

    return next()
  })
}

export async function configureTelegramExperience(config: TelegramRuntimeConfig) {
  const bot = new TelegramApi(config.botToken)
  await Promise.all([
    bot.call('setMyName', { name: 'AERA' }),
    bot.call('setMyDescription', {
      description:
        'AERA — бизнес-аналитика в Telegram: показатели, инсайты, интеграции, тариф и поддержка.',
      language_code: 'ru',
    }),
    bot.call('setMyShortDescription', {
      short_description: 'AERA — аналитика бизнеса в Telegram',
      language_code: 'ru',
    }),
    bot.call('setMyCommands', {
      commands: [
        { command: 'start', description: 'Главное меню AERA' },
        { command: 'menu', description: 'Все разделы' },
        { command: 'app', description: 'Открыть AERA' },
        { command: 'summary', description: 'Короткая сводка' },
        { command: 'payment', description: 'Тариф и оплата' },
        { command: 'integrations', description: 'Интеграции' },
        { command: 'support', description: 'Поддержка' },
        { command: 'settings', description: 'Настройки' },
      ],
    }),
    bot.call('setChatMenuButton', {
      menu_button: { type: 'commands' },
    }),
  ])
}
