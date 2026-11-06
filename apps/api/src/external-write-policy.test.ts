import { describe, expect, it } from 'vitest'
import {
  checkExternalWriteApproval,
  externalWriteConfirmationMessage,
  isExternalWriteRequest,
  isUnboundConfirmation,
  type ExternalWriteExecution,
  type VerifiedExternalWriteApproval,
} from './external-write-policy'

const action: ExternalWriteExecution = {
  workspaceId: 'ws_a',
  actorId: 'user_a',
  connectionId: 'conn_amo',
  providerKey: 'amocrm',
  operation: 'update',
  targetId: 'deal_12',
  exactPayloadHash: 'sha256-of-exact-change',
  now: '2026-11-06T12:05:00.000Z',
  canWriteWorkspace: true,
  providerHasWritePermission: true,
}
const approval: VerifiedExternalWriteApproval = {
  proposalId: 'proposal_a',
  workspaceId: action.workspaceId,
  actorId: action.actorId,
  connectionId: action.connectionId,
  providerKey: action.providerKey,
  operation: action.operation,
  targetId: action.targetId,
  exactPayloadHash: action.exactPayloadHash,
  presentedAt: '2026-11-06T12:00:00.000Z',
  confirmedAt: '2026-11-06T12:01:00.000Z',
  expiresAt: '2026-11-06T12:10:00.000Z',
  consumedAt: null,
  status: 'approved',
}

describe('external CRM mutation authority', () => {
  it('refuses the original client instruction, unbound yes and all missing approvals', () => {
    expect(checkExternalWriteApproval(action, null)).toEqual({
      allowed: false,
      reason: 'CONFIRMATION_REQUIRED',
    })
    expect(isUnboundConfirmation('Подтверждаю')).toBe(true)
    expect(isUnboundConfirmation('yes')).toBe(true)
    expect(isUnboundConfirmation('Подтверждаю изменение сделки 12')).toBe(false)
  })

  it('requires an independent later confirmation for the exact scoped proposal', () => {
    expect(checkExternalWriteApproval(action, approval)).toEqual({ allowed: true })
    for (const field of [
      'workspaceId',
      'actorId',
      'connectionId',
      'providerKey',
      'operation',
      'targetId',
      'exactPayloadHash',
    ] as const) {
      const changed = { ...approval, [field]: 'unauthorized-change' }
      expect(checkExternalWriteApproval(action, changed)).toEqual({
        allowed: false,
        reason: 'CONFIRMATION_MISMATCH',
      })
    }
  })

  it('fails closed on absent write scopes, stale approval, replay and initial-turn consent', () => {
    expect(
      checkExternalWriteApproval({ ...action, canWriteWorkspace: false }, approval),
    ).toMatchObject({ allowed: false, reason: 'WRITE_PERMISSION_DENIED' })
    expect(
      checkExternalWriteApproval({ ...action, providerHasWritePermission: false }, approval),
    ).toMatchObject({ allowed: false, reason: 'WRITE_PERMISSION_DENIED' })
    expect(
      checkExternalWriteApproval(action, { ...approval, confirmedAt: approval.presentedAt }),
    ).toMatchObject({ allowed: false, reason: 'CONFIRMATION_EXPIRED' })
    expect(
      checkExternalWriteApproval(action, { ...approval, consumedAt: action.now }),
    ).toMatchObject({ allowed: false, reason: 'CONFIRMATION_ALREADY_CONSUMED' })
    expect(
      checkExternalWriteApproval({ ...action, now: '2026-11-06T12:15:00Z' }, approval),
    ).toMatchObject({ allowed: false, reason: 'CONFIRMATION_EXPIRED' })
    expect(
      checkExternalWriteApproval(action, { ...approval, status: 'rejected' }),
    ).toMatchObject({ allowed: false, reason: 'CONFIRMATION_REQUIRED' })
  })

  it('asks for confirmation on mutation intents, never treats information questions as commands', () => {
    for (const text of [
      'Создай задачу в amoCRM для сделки 12',
      'Измени ответственного в Битрикс24',
      'Удали контакт в CRM',
      'update deal in Salesforce',
      'Внеси в МойСклад новый заказ',
    ])
      expect(isExternalWriteRequest(text), text).toBe(true)
    for (const text of [
      'Что изменилось в CRM?',
      'Как создать задачу в amoCRM?',
      'Покажи выручку за месяц',
      'Расскажи об изменении данных',
    ])
      expect(isExternalWriteRequest(text), text).toBe(false)

    const ru = externalWriteConfirmationMessage('ru')
    const en = externalWriteConfirmationMessage('en')
    expect(ru).toContain('пока не подготовлено')
    expect(ru).toContain('подтверждать ещё нечего')
    expect(ru).toContain('до/после')
    expect(ru).toContain('Данные не изменены')
    expect(ru).not.toContain('Подтверждаете изменение')
    expect(en).toContain('nothing to approve yet')
    expect(en).toContain('separate authenticated approval')
    expect(en).toContain('Nothing was changed')
    expect(en).not.toContain('Do you confirm the proposed')
    expect(externalWriteConfirmationMessage('en', true)).toContain('No data was changed')
  })
})
