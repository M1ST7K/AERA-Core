import type { DeliveryResult } from '@aera/domain'
import './report-subscriptions'

declare module './report-subscriptions' {
  /** Compatibility name retained for bootstrap/test seams while delivery semantics are provider-neutral. */
  export type TelegramSendResult = DeliveryResult
  /** Compatibility name retained for existing callers; implementations now return provider-neutral DeliveryResult. */
  export type TelegramReportSender = (input: {
    chatId: string
    text: string
  }) => Promise<DeliveryResult>
}
