import {
  formatNotice,
  rejectedDelivery,
  retryableDelivery,
  acceptedDelivery,
  unknownDelivery,
  type ChannelNotice,
  type DeliveryResult,
  type NoticeCopyChannel,
} from '@aera/domain'
import { MailAddressError, SmtpReplyError, SmtpUnconfirmedDeliveryError } from './email'
import type { SalesMail } from './sales-routes'
import type { TelegramReportSender } from './report-subscriptions'

/**
 * A channel a cabinet notice is copied to. The adapter finds the user's destination, formats the
 * notice for its channel and sends it. `null` means the user has no destination there (MAX not
 * linked, email not confirmed): nothing was attempted and nothing is recorded.
 */
export type NoticeChannelAdapter = {
  channel: NoticeCopyChannel
  send(userId: string, workspaceId: string, notice: ChannelNotice): Promise<DeliveryResult | null>
}

export function maxNoticeChannel(deps: {
  accounts: {
    getAccountByUserId(
      userId: string,
    ): Promise<
      | {
          workspaceId: string
          chatId: string
          language: 'ru' | 'en'
          stoppedAt: string | null
        }
      | null
    >
  }
  sendText(chatId: string, text: string): Promise<DeliveryResult>
  baseUrl: string
}): NoticeChannelAdapter {
  return {
    channel: 'max',
    send: async (userId, workspaceId, notice) => {
      const account = await deps.accounts.getAccountByUserId(userId)
      if (!account || account.workspaceId !== workspaceId || account.stoppedAt) return null
      const message = formatNotice('max', notice, {
        baseUrl: deps.baseUrl,
        lang: account.language,
      })
      return deps.sendText(account.chatId, message.text)
    },
  }
}

/**
 * Trial notices only. Other Telegram messages remain owned by the existing digest/alerts
 * scheduler; the notice runtime filters non-trial events before calling this adapter.
 * The account must still be linked to the same workspace and notifications must be enabled.
 */
export function telegramTrialNoticeChannel(deps: {
  accounts: {
    getAccountByUserId(
      userId: string,
    ): Promise<
      | {
          workspaceId: string
          telegramUserId: string
          language: 'ru' | 'en'
          notificationsEnabled: boolean
        }
      | undefined
    >
  }
  send: TelegramReportSender
  baseUrl: string
}): NoticeChannelAdapter {
  return {
    channel: 'telegram',
    send: async (userId, workspaceId, notice) => {
      const account = await deps.accounts.getAccountByUserId(userId)
      if (!account || account.workspaceId !== workspaceId || !account.notificationsEnabled) return null
      const message = formatNotice('telegram', notice, {
        baseUrl: deps.baseUrl,
        lang: account.language,
      })
      const result = await deps.send({ chatId: account.telegramUserId, text: message.text })
      if (result.ok) return acceptedDelivery(result.messageId)
      if (result.kind === 'retryable') return retryableDelivery('TELEGRAM_UNAVAILABLE')
      if (result.kind === 'rejected') return rejectedDelivery('TELEGRAM_REJECTED')
      return unknownDelivery('TELEGRAM_UNCONFIRMED')
    },
  }
}

/** Sends one plain-text email and reports what the provider proved. */
export type EmailSend = (input: {
  workspaceId: string
  to: string
  subject: string
  text: string
}) => Promise<DeliveryResult>

/** The mail transport as a channel send: an accepted message carries the provider's id. */
export function emailSend(mail: SalesMail, from: string): EmailSend {
  return async (input) => {
    try {
      const { acceptanceId } = await mail({ ...input, from })
      return acceptedDelivery(acceptanceId)
    } catch (error) {
      // Sent but never confirmed: it may have arrived, so it is not retried.
      if (error instanceof SmtpUnconfirmedDeliveryError) return unknownDelivery('SMTP_UNCONFIRMED')
      // A malformed address never succeeds.
      if (error instanceof MailAddressError)
        return error.label === 'recipient'
          ? rejectedDelivery('INVALID_RECIPIENT')
          : rejectedDelivery('INVALID_MESSAGE')
      // The reply code decides: 5xx is final (a refused recipient or message), 4xx is transient.
      if (error instanceof SmtpReplyError && error.permanent)
        return rejectedDelivery(error.stage === 'RCPT TO' ? 'INVALID_RECIPIENT' : 'SMTP_REJECTED')
      // Anything else (provider down, timeout before sending, 4xx) may succeed on a retry.
      return retryableDelivery('PROVIDER_UNAVAILABLE')
    }
  }
}

type EmailUsers = {
  getUser(
    userId: string,
  ): Promise<
    { email: string; emailVerifiedAt?: string | null; disabledAt?: string | null } | undefined
  >
}

/** The account email, once the user has proved they own it. */
export async function confirmedEmail(users: EmailUsers, userId: string): Promise<string | null> {
  const user = await users.getUser(userId)
  return user && user.emailVerifiedAt && !user.disabledAt ? user.email : null
}

export function emailNoticeChannel(deps: {
  users: EmailUsers
  send: EmailSend
  baseUrl: string
}): NoticeChannelAdapter {
  return {
    channel: 'email',
    send: async (userId, workspaceId, notice) => {
      const to = await confirmedEmail(deps.users, userId)
      if (!to) return null
      const message = formatNotice('email', notice, { baseUrl: deps.baseUrl, lang: 'ru' })
      return deps.send({ workspaceId, to, subject: message.subject!, text: message.text })
    },
  }
}