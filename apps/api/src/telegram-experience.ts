import { timingSafeEqual } from 'node:crypto'
import type { TelegramStore } from '@aera/db'
import type { ApiApp } from './app'
import type { TelegramRuntimeConfig } from './telegram'
import { escapeHtml, languageFromCode, type Lang } from './telegram-text'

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
    from?: TelegramFrom
    text?: string
  }
  callback_query?: {
    id?: string
    data?: string
    from?: TelegramFrom
    message?: { message_id?: number; chat?: { id?: number } }
  }
}

type TelegramFrom = { id?: number; first_name?: string; language_code?: string }

/**
 * The language to answer in: the saved choice of a linked account, otherwise the Telegram
 * interface language of this message.
 */
export async function chatLanguage(
  store: Pick<TelegramStore, 'getAccount'> | undefined,
  from: TelegramFrom | undefined,
): Promise<Lang> {
  if (store && from?.id !== undefined) {
    const account = await store.getAccount(String(from.id)).catch(() => undefined)
    if (account) return account.language
  }
  return languageFromCode(from?.language_code)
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
/** Both languages are recognised: a keyboard sent before a language switch keeps working. */
export const SUMMARY_BUTTONS: Record<Lang, string> = { ru: SUMMARY_BUTTON, en: 'Summary' }
export const CHANGES_BUTTONS: Record<Lang, string> = { ru: CHANGES_BUTTON, en: 'What changed' }
export const isSummaryButton = (text: string) => Object.values(SUMMARY_BUTTONS).includes(text)
export const isChangesButton = (text: string) => Object.values(CHANGES_BUTTONS).includes(text)

type Copy = {
  open: string
  support: string
  placeholder: string
  overview: string
  insights: string
  sources: string
  settings: string
  billing: string
  allSections: string
  askAboutPayment: string
  menu: string
}

const COPY: Record<Lang, Copy> = {
  ru: {
    open: 'Открыть AERA',
    support: 'Поддержка',
    placeholder: 'Спросите про выручку, сделки или конверсию',
    overview: 'Показатели',
    insights: 'Изменения',
    sources: 'Подключения',
    settings: 'Уведомления',
    billing: 'Тарифы',
    allSections: 'Все разделы',
    askAboutPayment: 'Задать вопрос об оплате',
    menu: '<b>Разделы AERA</b>',
  },
  en: {
    open: 'Open AERA',
    support: 'Support',
    placeholder: 'Ask about revenue, deals or conversion',
    overview: 'Numbers',
    insights: 'Changes',
    sources: 'Connections',
    settings: 'Notifications',
    billing: 'Plans',
    allSections: 'All sections',
    askAboutPayment: 'Ask about payment',
    menu: '<b>AERA sections</b>',
  },
}

/** Four quiet buttons under the input field; everything else lives in the app. */
export function persistentMenu(config: TelegramRuntimeConfig, lang: Lang = 'ru'): ReplyKeyboard {
  const copy = COPY[lang]
  return {
    keyboard: [
      [{ text: SUMMARY_BUTTONS[lang] }, { text: CHANGES_BUTTONS[lang] }],
      [
        { text: copy.open, web_app: { url: appUrl(config) } },
        { text: copy.support, web_app: { url: appUrl(config, 'support') } },
      ],
    ],
    resize_keyboard: true,
    is_persistent: true,
    input_field_placeholder: copy.placeholder,
  }
}

/** Every section opens the app directly: one tap, no intermediate messages. */
export function telegramProductMenu(
  config: TelegramRuntimeConfig,
  lang: Lang = 'ru',
): InlineKeyboard {
  const copy = COPY[lang]
  return {
    inline_keyboard: [
      [{ text: copy.open, web_app: { url: appUrl(config) } }],
      [
        { text: copy.overview, web_app: { url: appUrl(config, 'overview') } },
        { text: copy.insights, web_app: { url: appUrl(config, 'insights') } },
      ],
      [
        { text: copy.sources, web_app: { url: appUrl(config, 'sources') } },
        { text: copy.settings, web_app: { url: appUrl(config, 'settings') } },
      ],
      [
        { text: copy.billing, callback_data: 'experience:billing' },
        { text: copy.support, web_app: { url: appUrl(config, 'support') } },
      ],
    ],
  }
}

function backKeyboard(
  config: TelegramRuntimeConfig,
  label: string,
  tab: string | undefined,
  lang: Lang,
): InlineKeyboard {
  return {
    inline_keyboard: [
      [{ text: label, web_app: { url: appUrl(config, tab) } }],
      [{ text: COPY[lang].allSections, callback_data: 'experience:menu' }],
    ],
  }
}

function billingKeyboard(config: TelegramRuntimeConfig, lang: Lang): InlineKeyboard {
  return {
    inline_keyboard: [
      [{ text: COPY[lang].askAboutPayment, web_app: { url: appUrl(config, 'support') } }],
      [{ text: COPY[lang].allSections, callback_data: 'experience:menu' }],
    ],
  }
}

export const telegramBillingText =
  '<b>Тарифы AERA</b>\n\n' +
  'START — <b>1 490 ₽/мес</b>\n' +
  'BUSINESS — <b>4 990 ₽/мес</b>\n' +
  'PRO — <b>11 990 ₽/мес</b>\n\n' +
  '7 дней бесплатно. Отсчёт начинается, когда AERA получит первые данные из CRM.\n\n' +
  'Оплатить или сменить тариф пока можно через поддержку — напишите нам.'

const telegramBillingTextEn =
  '<b>AERA plans</b>\n\n' +
  'START — <b>$29/month</b>\n' +
  'BUSINESS — <b>$69/month</b>\n' +
  'PRO — <b>$149/month</b>\n\n' +
  '7 days free. The trial starts when AERA gets the first data from your CRM.\n\n' +
  'For now, to pay or change your plan, message our support.'

export const billingText = (lang: Lang = 'ru') =>
  lang === 'en' ? telegramBillingTextEn : telegramBillingText

export const welcomeText = (name: string | undefined, lang: Lang = 'ru') =>
  lang === 'en'
    ? `<b>${name ? `Hello, ${escapeHtml(name)}.` : 'Hello.'}</b>\n\n` +
      'AERA watches the sales in your CRM. Once a day we send a short summary, and if something ' +
      'changes sharply, we message you right away.\n\n' +
      'To start, open AERA with the button below and sign in. Then you can ask in a plain ' +
      'message, for example: “how many deals this month”.'
    : `<b>${name ? `Здравствуйте, ${escapeHtml(name)}.` : 'Здравствуйте.'}</b>\n\n` +
      'AERA следит за продажами в вашей CRM. Раз в день пришлём короткую сводку, а если что-то ' +
      'резко изменится — напишем сразу.\n\n' +
      'Чтобы начать, откройте AERA кнопкой ниже и войдите в аккаунт. Потом можно спрашивать обычным ' +
      'сообщением, например: «сколько сделок за месяц».'

type Section = { title: string; body: string; label: string; tab?: string }

const sectionCopy: Record<Lang, Record<string, Section>> = {
  ru: {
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
  },
  en: {
    app: {
      title: 'AERA',
      body: 'All numbers, changes and settings in one place.',
      label: 'Open AERA',
    },
    overview: {
      title: 'Numbers',
      body: 'The key numbers for the period, how they changed and the state of the data.',
      label: 'Open numbers',
      tab: 'overview',
    },
    insights: {
      title: 'Changes',
      body: 'What noticeably changed in sales and where to take a closer look.',
      label: 'Open changes',
      tab: 'insights',
    },
    sources: {
      title: 'Connections',
      body: 'Your CRM and other systems: when the data was updated and whether everything works.',
      label: 'Open connections',
      tab: 'sources',
    },
    support: {
      title: 'Support',
      body: 'Write to us — the reply will come here, in Telegram.',
      label: 'Message support',
      tab: 'support',
    },
    settings: {
      title: 'Notifications',
      body: 'Daily summary and urgent messages: what to send to this chat.',
      label: 'Open notifications',
      tab: 'settings',
    },
  },
}

const sectionMessage = (section: Section) => `<b>${section.title}</b>\n\n${section.body}`

export function registerTelegramExperience(
  app: ApiApp,
  config: TelegramRuntimeConfig,
  store?: Pick<TelegramStore, 'getAccount'>,
) {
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
      const lang = await chatLanguage(store, callback.from)
      await bot.call('answerCallbackQuery', { callback_query_id: callback.id })
      await bot.deleteMessage(chatId, callback.message.message_id).catch(() => undefined)

      if (callback.data === 'experience:billing') {
        await bot.sendMessage(chatId, billingText(lang), billingKeyboard(config, lang))
        return c.json({ ok: true })
      }
      if (callback.data === 'experience:menu') {
        await bot.sendMessage(chatId, COPY[lang].menu, telegramProductMenu(config, lang))
        return c.json({ ok: true })
      }
      if (callback.data?.startsWith('experience:open:')) {
        const key = callback.data.slice('experience:open:'.length)
        const section = sectionCopy[lang][key]
        if (section) {
          await bot.sendMessage(
            chatId,
            sectionMessage(section),
            backKeyboard(config, section.label, section.tab, lang),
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
    // `/start phone` (the website's Free-plan link) belongs to the main handler's phone step.
    const phoneStart = command === '/start' && text.split(/\s+/)[1] === 'phone'
    const handled =
      (command === '/start' && !phoneStart) ||
      command === '/app' ||
      command === '/menu' ||
      command === '/payment' ||
      command === '/pricing' ||
      command === '/integrations' ||
      command === '/settings' ||
      text === '☰ Меню' ||
      text === '💳 Оплата'
    if (!handled) return next()
    const lang = await chatLanguage(store, message.from)

    if (command === '/start' || command === '/app') {
      await bot.sendMessage(
        message.chat.id,
        welcomeText(message.from?.first_name, lang),
        persistentMenu(config, lang),
      )
      return c.json({ ok: true })
    }

    // '☰ Меню' is the button of the previous keyboard, still shown to users until /start.
    if (command === '/menu' || text === '☰ Меню') {
      if (text === '☰ Меню')
        await bot.deleteMessage(message.chat.id, message.message_id).catch(() => undefined)
      await bot.sendMessage(message.chat.id, COPY[lang].menu, telegramProductMenu(config, lang))
      return c.json({ ok: true })
    }

    if (command === '/payment' || command === '/pricing' || text === '💳 Оплата') {
      if (text === '💳 Оплата')
        await bot.deleteMessage(message.chat.id, message.message_id).catch(() => undefined)
      await bot.sendMessage(message.chat.id, billingText(lang), billingKeyboard(config, lang))
      return c.json({ ok: true })
    }

    if (command === '/integrations') {
      const section = sectionCopy[lang]['sources']!
      await bot.sendMessage(
        message.chat.id,
        sectionMessage(section),
        backKeyboard(config, section.label, section.tab, lang),
      )
      return c.json({ ok: true })
    }

    if (command === '/settings') {
      const section = sectionCopy[lang]['settings']!
      await bot.sendMessage(
        message.chat.id,
        sectionMessage(section),
        backKeyboard(config, section.label, section.tab, lang),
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

export const DESCRIPTION_EN =
  'AERA watches the sales in your CRM and messages you here when something changes: fewer ' +
  'leads, lower conversion, more cancellations. Once a day, a short summary with the key ' +
  'numbers. Ask questions in plain messages: “how many deals this month?”'
export const SHORT_DESCRIPTION_EN =
  'Watches the sales in your CRM and tells you when something changes'

/** Bot profile per language; `en` is also the default for every other interface language. */
export const BOT_PROFILE: Record<
  Lang,
  {
    description: string
    shortDescription: string
    commands: Array<{ command: string; description: string }>
  }
> = {
  ru: {
    description: DESCRIPTION,
    shortDescription: SHORT_DESCRIPTION,
    commands: [
      { command: 'summary', description: 'Сводка за 7 дней' },
      { command: 'menu', description: 'Все разделы' },
      { command: 'payment', description: 'Тарифы и оплата' },
      { command: 'support', description: 'Поддержка' },
      { command: 'alerts', description: 'Частота предупреждений о данных' },
      { command: 'language', description: 'Язык / Language' },
      { command: 'start', description: 'Начать заново' },
    ],
  },
  en: {
    description: DESCRIPTION_EN,
    shortDescription: SHORT_DESCRIPTION_EN,
    commands: [
      { command: 'summary', description: 'Summary for 7 days' },
      { command: 'menu', description: 'All sections' },
      { command: 'payment', description: 'Plans and payment' },
      { command: 'support', description: 'Support' },
      { command: 'alerts', description: 'Data warning frequency' },
      { command: 'language', description: 'Language / Язык' },
      { command: 'start', description: 'Start over' },
    ],
  },
}

type BotCall = (method: string, payload: Record<string, unknown>) => Promise<unknown>

/**
 * Sets the bot profile for Russian (`ru`), English (`en`) and the default (no language code,
 * English). `call` is injectable so tests never reach the Bot API.
 */
export async function configureTelegramExperience(
  config: TelegramRuntimeConfig,
  call: BotCall = (method, payload) => new TelegramApi(config.botToken).call(method, payload),
) {
  const targets: Array<{ lang: Lang; code?: string }> = [
    { lang: 'ru', code: 'ru' },
    { lang: 'en', code: 'en' },
    // Without language_code the texts apply to every interface language without its own.
    { lang: 'en' },
  ]
  await Promise.all([
    ...targets.flatMap(({ lang, code }) => {
      const profile = BOT_PROFILE[lang]
      const scope = code ? { language_code: code } : {}
      return [
        call('setMyName', { name: 'AERA', ...scope }),
        call('setMyDescription', { description: profile.description, ...scope }),
        call('setMyShortDescription', { short_description: profile.shortDescription, ...scope }),
        call('setMyCommands', { commands: profile.commands, ...scope }),
      ]
    }),
    call('setChatMenuButton', {
      menu_button: { type: 'web_app', text: 'AERA', web_app: { url: appUrl(config) } },
    }),
  ])
}
