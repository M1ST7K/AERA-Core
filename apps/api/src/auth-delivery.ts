import type { AuthDelivery, AuthDeliveryMessage } from '@aera/auth'
import type { WorkspaceInvitationDelivery, WorkspaceInvitationMessage } from './team-delivery'

export type ResendAuthDeliveryConfig = {
  apiKey: string
  from: string
  publicAppUrl: string
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')
}

export class ResendAuthDelivery implements AuthDelivery {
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
      category: 'email_verification',
    })
  }

  sendEmailChange(message: AuthDeliveryMessage): Promise<void> {
    const url = new URL('/confirm-email-change', this.config.publicAppUrl)
    url.hash = `token=${encodeURIComponent(message.token)}`
    return this.send({
      message,
      subject: 'Подтвердите новый email в AERA',
      actionLabel: 'Подтвердить новый email',
      actionUrl: url.toString(),
      intro: 'Подтвердите новый адрес электронной почты для вашего аккаунта AERA.',
      category: 'email_change',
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
      category: 'password_reset',
    })
  }

  private async send(input: {
    message: AuthDeliveryMessage
    subject: string
    actionLabel: string
    actionUrl: string
    intro: string
    category: 'email_verification' | 'email_change' | 'password_reset'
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
            value: input.category,
          },
        ],
      }),
    })
    if (!response.ok) throw new Error(`Auth email delivery failed with status ${response.status}`)
  }
}


export class ResendWorkspaceInvitationDelivery implements WorkspaceInvitationDelivery {
  constructor(
    private readonly config: ResendAuthDeliveryConfig,
    private readonly doFetch: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {}

  async sendWorkspaceInvitation(message: WorkspaceInvitationMessage): Promise<void> {
    const url = new URL('/accept-invite', this.config.publicAppUrl)
    url.hash = `token=${encodeURIComponent(message.token)}`
    const expiresAt = new Date(message.expiresAt).toLocaleString('ru-RU', {
      timeZone: 'UTC',
      timeZoneName: 'short',
    })
    const role = message.role === 'admin' ? 'администратор' : 'участник'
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
        html: `<p>Вас пригласили в рабочее пространство <strong>${escapeHtml(message.workspaceName)}</strong> как ${escapeHtml(role)}.</p><p><a href="${escapeHtml(url.toString())}">Принять приглашение</a></p><p>Ссылка действует до ${escapeHtml(expiresAt)}.</p><p>Если вы не ожидали это приглашение, письмо можно проигнорировать.</p>`,
        text: `Вас пригласили в рабочее пространство ${message.workspaceName} как ${role}.\n\nПринять приглашение: ${url.toString()}\n\nСсылка действует до ${expiresAt}.\n\nЕсли вы не ожидали это приглашение, письмо можно проигнорировать.`,
        tags: [{ name: 'category', value: 'workspace_invitation' }],
      }),
    })
    if (!response.ok)
      throw new Error(`Workspace invitation delivery failed with status ${response.status}`)
  }
}
