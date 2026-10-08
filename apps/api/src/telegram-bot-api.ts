export type TelegramMessage = {
  message_id: number
  chat: { id: number; type: string }
  from?: {
    id: number
    first_name: string
    last_name?: string
    username?: string
    language_code?: string
  }
  text?: string
}

export type TelegramUpdate = {
  update_id: number
  message?: TelegramMessage
}

type TelegramResponse<T> = { ok: true; result: T } | { ok: false; description?: string }

export class TelegramBotApi {
  private readonly base: string

  constructor(
    token: string,
    private readonly miniAppUrl: string,
  ) {
    this.base = `https://api.telegram.org/bot${token}`
  }

  async call<T>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
    const response = await fetch(`${this.base}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const body = (await response.json()) as TelegramResponse<T>
    if (!response.ok || !body.ok)
      throw new Error(`Telegram ${method} failed: ${'description' in body ? body.description ?? response.status : response.status}`)
    return body.result
  }

  async configure() {
    await this.call('deleteWebhook', { drop_pending_updates: false })
    await Promise.all([
      this.call('setMyName', { name: 'AERA' }),
      this.call('setMyDescription', {
        description:
          'AERA — бизнес-аналитика по вашим CRM и источникам. KPI, инсайты, качество данных, синхронизации и поддержка в Telegram.',
      }),
      this.call('setMyShortDescription', {
        short_description: 'Ваши KPI, инсайты и состояние данных — прямо в Telegram.',
      }),
      this.call('setMyCommands', {
        commands: [
          { command: 'dashboard', description: 'Сводка бизнеса' },
          { command: 'insights', description: 'Важные инсайты' },
          { command: 'connections', description: 'Интеграции и синхронизации' },
          { command: 'quality', description: 'Качество данных' },
          { command: 'digest', description: 'Дайджест сейчас' },
          { command: 'support', description: 'Поддержка AERA' },
          { command: 'settings', description: 'Настройки уведомлений' },
          { command: 'unlink', description: 'Отвязать Telegram' },
        ],
      }),
      this.call('setChatMenuButton', {
        menu_button: { type: 'web_app', text: 'Открыть AERA', web_app: { url: this.miniAppUrl } },
      }),
    ])
  }

  getUpdates(offset: number, signal?: AbortSignal) {
    return fetch(`${this.base}/getUpdates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        offset,
        timeout: 25,
        allowed_updates: ['message'],
      }),
      signal,
    })
      .then(async (response) => {
        const body = (await response.json()) as TelegramResponse<TelegramUpdate[]>
        if (!body.ok) throw new Error('Telegram getUpdates failed')
        return body.result
      })
  }

  sendMessage(chatId: string | number, text: string, options: Record<string, unknown> = {}) {
    return this.call('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...options,
    })
  }

  miniAppKeyboard() {
    return {
      inline_keyboard: [[{ text: 'Открыть AERA', web_app: { url: this.miniAppUrl } }]],
    }
  }
}
