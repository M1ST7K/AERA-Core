import { escapeHtml } from './email'
import type { LoginAlertEmail, LoginAlertTransport } from './login-alerts'

/** Any of the API's email transports ({ to, subject, text, html }); login alerts use the same one. */
export type InviteTransport = LoginAlertTransport

export type InviteEmail = {
  email: string
  token: string
  workspaceName: string
  inviterName: string
  role: 'admin' | 'member'
  expiresAt: string
}

export function inviteUrl(base: string, token: string): string {
  const url = new URL(base)
  url.pathname = '/invite'
  url.search = ''
  url.hash = ''
  url.searchParams.set('token', token)
  return url.toString()
}

export function inviteMessage(input: InviteEmail, baseUrl: string): LoginAlertEmail {
  const url = inviteUrl(baseUrl, input.token)
  const role = input.role === 'admin' ? 'администратор' : 'участник'
  const until = new Date(input.expiresAt).toLocaleDateString('ru-RU', {
    day: 'numeric',
    month: 'long',
    timeZone: 'Europe/Moscow',
  })
  const subject = `Приглашение в «${input.workspaceName}» — AERA`
  const text = [
    'Здравствуйте.',
    '',
    `${input.inviterName} приглашает вас в компанию «${input.workspaceName}» в AERA. Роль: ${role}.`,
    'Откройте ссылку, войдите или зарегистрируйтесь с этим адресом почты:',
    url,
    '',
    `Приглашение действует до ${until} и только для этого адреса.`,
    'Если вы не ждали приглашения, просто проигнорируйте письмо.',
  ].join('\n')
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head><body style="margin:0;padding:40px 16px;background:#0b0c10;font-family:Arial,Helvetica,sans-serif;color:#0b0c10"><table role="presentation" width="100%"><tr><td align="center"><table role="presentation" width="100%" style="max-width:600px"><tr><td style="padding:0 6px 20px;color:#fffaf1;font-size:18px;font-weight:800;letter-spacing:.18em">AERA</td></tr><tr><td style="padding:40px;border-radius:28px;background:#fffaf1"><div style="margin-bottom:12px;color:#7a746a;font-size:11px;font-weight:700;letter-spacing:.16em;text-transform:uppercase">Приглашение</div><h1 style="margin:0 0 20px;font-size:30px;line-height:1.12">Вас приглашают в «${escapeHtml(input.workspaceName)}».</h1><p style="color:#56524c;font-size:16px;line-height:1.65">${escapeHtml(input.inviterName)} добавляет вас в компанию в AERA. Роль: ${role}. Войдите или зарегистрируйтесь с этим адресом почты.</p><p style="margin:28px 0"><a href="${escapeHtml(url)}" style="display:inline-block;padding:14px 22px;border-radius:999px;background:#0b0c10;color:#fffaf1;text-decoration:none;font-weight:700">Принять приглашение</a></p><p style="color:#8a8379;font-size:12px;line-height:1.6">Приглашение действует до ${escapeHtml(until)} и только для этого адреса. Если вы не ждали его, ничего делать не нужно.</p></td></tr></table></td></tr></table></body></html>`
  return { to: input.email, subject, text, html }
}

/** Local/demo only: prints the link instead of sending it. Never used in production. */
export function consoleInviteTransport(): InviteTransport {
  return async (email) => {
    const link = /https?:\/\/\S+\/invite\?token=\S+/.exec(email.text)?.[0] ?? ''
    console.warn(`[api] local workspace invite for ${email.to}: ${link}`)
  }
}
