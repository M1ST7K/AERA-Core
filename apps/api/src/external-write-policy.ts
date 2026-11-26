/**
 * AERA external-system mutation contract.
 *
 * Source credentials and a natural-language request are NEVER write authority.
 * Adapters must fail closed until a durable server-side approval for the exact
 * operation is consumed once; MCP and current Ask AERA remain read-only.
 */

export type ExternalWriteOperation = 'create' | 'update' | 'delete' | 'send' | 'transition'

/**
 * This record MUST come from an authoritative workspace-scoped approval store,
 * never from a model response, client request body, webhook or provider payload.
 */
export type VerifiedExternalWriteApproval = {
  proposalId: string
  workspaceId: string
  actorId: string
  connectionId: string
  providerKey: string
  operation: ExternalWriteOperation
  targetId: string
  /** SHA-256 of the canonical proposed request; includes every field and destination. */
  exactPayloadHash: string
  /** Recorded when the actor was shown the immutable exact-change preview. */
  presentedAt: string
  /** Different, later authenticated human action — not the initial request. */
  confirmedAt: string
  expiresAt: string
  /** Atomic consume/claim must reject any second execution attempt. */
  consumedAt: string | null
  status: 'approved' | 'rejected' | 'expired'
}

export type ExternalWriteExecution = {
  workspaceId: string
  actorId: string
  connectionId: string
  providerKey: string
  operation: ExternalWriteOperation
  targetId: string
  exactPayloadHash: string
  now: string
  canWriteWorkspace: boolean
  providerHasWritePermission: boolean
}

export type ExternalWriteBlockReason =
  | 'CONFIRMATION_REQUIRED'
  | 'CONFIRMATION_MISMATCH'
  | 'CONFIRMATION_EXPIRED'
  | 'CONFIRMATION_ALREADY_CONSUMED'
  | 'WRITE_PERMISSION_DENIED'

/**
 * Pure fail-closed predicate. Executing adapters must ALSO atomically claim the
 * approval via compare-and-swap in the same durable store before network I/O.
 * In an unknown provider outcome, never retry the mutation without reconciliation.
 */
export function checkExternalWriteApproval(
  operation: ExternalWriteExecution,
  approved: VerifiedExternalWriteApproval | null,
): { allowed: true } | { allowed: false; reason: ExternalWriteBlockReason } {
  if (!operation.canWriteWorkspace || !operation.providerHasWritePermission)
    return { allowed: false, reason: 'WRITE_PERMISSION_DENIED' }
  if (!approved || approved.status !== 'approved')
    return { allowed: false, reason: 'CONFIRMATION_REQUIRED' }
  if (approved.consumedAt !== null)
    return { allowed: false, reason: 'CONFIRMATION_ALREADY_CONSUMED' }
  const matched =
    approved.workspaceId === operation.workspaceId &&
    approved.actorId === operation.actorId &&
    approved.connectionId === operation.connectionId &&
    approved.providerKey === operation.providerKey &&
    approved.operation === operation.operation &&
    approved.targetId === operation.targetId &&
    approved.exactPayloadHash === operation.exactPayloadHash
  if (!matched) return { allowed: false, reason: 'CONFIRMATION_MISMATCH' }

  const presented = Date.parse(approved.presentedAt)
  const confirmed = Date.parse(approved.confirmedAt)
  const expires = Date.parse(approved.expiresAt)
  const now = Date.parse(operation.now)
  if (
    ![presented, confirmed, expires, now].every(Number.isFinite) ||
    confirmed <= presented ||
    confirmed > now ||
    expires < now ||
    expires <= presented
  )
    return { allowed: false, reason: 'CONFIRMATION_EXPIRED' }
  return { allowed: true }
}

// This classifier only determines how read-only Ask AERA responds.
// It is NOT an authorization check and must never trigger a provider write.
const CHANGE_VERB =
  /(?:^|[\s,:;!?])(?:создай|создайте|создать|сделай|сделайте|сделать|заведи|заведите|завести|добавь|добавьте|добавить|измени|измените|изменить|поменяй|поменяйте|поменять|обнови|обновите|обновить|исправь|исправить|внеси|внесите|внести|удали|удалите|удалить|назначь|назначить|перенеси|перенести|отправь|отправить|закрой|закрыть|поставь|поставьте|поставить|запиши|запишите|записать|create|add|update|edit|change|delete|remove|assign|send|close)(?=$|[\s.,:;!?])/iu
const WRITE_OBJECT =
  /(?:crm|битрикс|amo.?crm|мой.?склад|moysklad|hubspot|salesforce|zoho|pipedrive|сделк|задач|контакт|лид|контрагент|заказ|счет|счёт|платеж|платёж|карточк|ответственн|статус|запис|клиент|company|deal|lead|task|contact|order|invoice|record|customer)/iu
const INFORMATIONAL_OPENING =
  /^\s*(?:как|почему|зачем|что|какие|расскажи|объясни|how|why|what|explain)(?=$|[\s.,?!])/iu

const OUTSIDE_SYSTEM =
  /(?:crm|битрикс|bitrix|amo.?crm|мой.?склад|moysklad|hubspot|salesforce|zoho|pipedrive)/iu

/** The message names an outside system: Ask's own internal writes never handle it. */
export function namesOutsideSystem(message: string): boolean {
  return OUTSIDE_SYSTEM.test(message)
}

export function isExternalWriteRequest(message: string): boolean {
  if (message.length > 500 || INFORMATIONAL_OPENING.test(message)) return false
  return CHANGE_VERB.test(message) && WRITE_OBJECT.test(message)
}

export function isUnboundConfirmation(message: string): boolean {
  return /^(?:да|согласен|согласна|подтверждаю|подтвердить|ок|okay|yes|confirm|approved)[.!\s]*$/iu.test(
    message.trim(),
  )
}

export function externalWriteConfirmationMessage(locale: 'ru' | 'en', unbound = false): string {
  if (locale === 'en')
    return unbound
      ? 'There is no prepared external-system change to approve. Tell me which CRM, record and fields you want to change. No data was changed.'
      : 'No external CRM change has been prepared, so there is nothing to approve yet. Please specify the CRM, record, action and fields to change. AERA must first verify rights and display the exact before/after preview, then request your separate authenticated approval for that one action. Your initial request or a later unbound yes is never authorization. Nothing was changed.'
  return unbound
    ? 'Нет подготовленного действия для подтверждения. Уточните CRM, запись и поля, которые нужно изменить. Данные не изменены.'
    : 'Изменение во внешней CRM пока не подготовлено — подтверждать ещё нечего. Уточните систему, запись, действие и поля. Сначала AERA проверит права и покажет точные значения до/после и последствия, затем отдельно попросит вас подтвердить именно эту операцию. Первоначальный запрос или просто «да» не являются разрешением. Данные не изменены.'
}
