import type { AuthDelivery, AuthDeliveryMessage } from '@aera/auth'

export type ResendAuthDeliveryConfig = {
  apiKey: string
  from: string
  publicAppUrl: string
}

export type WorkspaceInviteDeliveryMessage = {
  email: string
  workspaceName: string
  inviterName: string
  role: 'admin' | 'member'
  token: string
  expiresAt: string
}

export interface WorkspaceInviteDelivery {
  sendWorkspaceInvite(message: WorkspaceInviteDeliveryMessage): Promise<void>
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')
}

export class ResendAuthDelivery implements AuthDelivery, WorkspaceInviteDelivery {
  constructor(
    private readonly config: ResendAuthDeliveryConfig,
    private readonly doFetch: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {}

  sendEmailVerification(message: AuthDeliveryMessage): Promise<void> {
    const url = new URL('/verify-email', this.config.publicAppUrl)
    url.hash = `token=${encodeURIComponent(message.token)}`
    return this.send({
      message,
      subject: 'Подтвердите email в AERA',
      actionLabel: 'Подтвердить email',
      actionUrl: url.toString(),
      intro: 'Подтвердите адрес электронной почты, чтобы продолжить настройку AERA.',
    })
  }

  sendPasswordReset(message: AuthDeliveryMessage): Promise<void> {
    const url = new URL('/reset-password', this.config.publicAppUrl)
    url.hash = `token=${encodeURIComponent(message.token)}`
    return this.send({
      message,
      subject: 'Восстановление пароля AERA',
      actionLabel: 'Задать новый пароль',
      actionUrl: url.toString(),
      intro: 'Мы получили запрос на смену пароля вашего аккаунта AERA.',
    })
  }

  async sendWorkspaceInvite(message: WorkspaceInviteDeliveryMessage): Promise<void> {
    const url = new URL('/team/accept', this.config.publicAppUrl)
    url.hash = `token=${encodeURIComponent(message.token)}`
    const actionUrl = escapeHtml(url.toString())
    const expiresAt = new Date(message.expiresAt).toLocaleString('ru-RU', {
      timeZone: 'UTC',
      timeZoneName: 'short',
    })
    const role = message.role === 'admin' ? 'Администратор' : 'Участник'
    const response = await this.doFetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: this.config.from,
        to: [message.email],
        subject: `Приглашение в ${message.workspaceName} — AERA`,
        html: `<p>Вас пригласил ${escapeHtml(message.inviterName)}.</p><p>Рабочее пространство: <strong>${escapeHtml(message.workspaceName)}</strong>.</p><p>Роль: ${role}.</p><p><a href="${actionUrl}">Принять приглашение</a></p><p>Ссылка действует до ${escapeHtml(expiresAt)}.</p>`,
        text: `Вас пригласил ${message.inviterName}.\n\nРабочее пространство: ${message.workspaceName}\nРоль: ${role}\n\nПринять приглашение: ${url.toString()}\n\nСсылка действует до ${expiresAt}.`,
        tags: [{ name: 'category', value: 'workspace_invite' }],
      }),
    })
    if (!response.ok)
      throw new Error(`Workspace invite delivery failed with status ${response.status}`)
  }

  private async send(input: {
    message: AuthDeliveryMessage
    subject: string
    actionLabel: string
    actionUrl: string
    intro: string
  }): Promise<void> {
    const name = escapeHtml(input.message.firstName)
    const actionUrl = escapeHtml(input.actionUrl)
    const expiresAt = new Date(input.message.expiresAt).toLocaleString('ru-RU', {
      timeZone: 'UTC',
      timeZoneName: 'short',
    })
    const response = await this.doFetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: this.config.from,
        to: [input.message.email],
        subject: input.subject,
        html: `<p>Здравствуйте, ${name}.</p><p>${escapeHtml(input.intro)}</p><p><a href="${actionUrl}">${escapeHtml(input.actionLabel)}</a></p><p>Ссылка действует до ${escapeHtml(expiresAt)}.</p><p>Если вы не запрашивали это действие, письмо можно проигнорировать.</p>`,
        text: `Здравствуйте, ${input.message.firstName}.\n\n${input.intro}\n\n${input.actionLabel}: ${input.actionUrl}\n\nСсылка действует до ${expiresAt}.\n\nЕсли вы не запрашивали это действие, письмо можно проигнорировать.`,
        tags: [
          {
            name: 'category',
            value: input.subject.includes('пароля') ? 'password_reset' : 'email_verification',
          },
        ],
      }),
    })
    if (!response.ok) throw new Error(`Auth email delivery failed with status ${response.status}`)
  }
}
