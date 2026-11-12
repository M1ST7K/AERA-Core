import { describe, expect, it } from 'vitest'
import {
  MOYSKLAD_ACCOUNT_PROOF_URL,
  moyskladAccountFromEmployeeResponse,
  validateMoyskladOwnerClaim,
} from './moysklad-vendor-owner-claim'
import type { MoyskladInstallation } from './moysklad-vendor-lifecycle'

const ownerWorkspace = 'ws_46e14927-b832-4dcc-a54d-18e242937bc6'
const otherWorkspace = 'ws_95a6f2d9-e707-4139-9d7d-f23fd22b55f3'
const accountId = '146d9605-e646-489c-b8c0-403a341a396d'
const installation: MoyskladInstallation = {
  appId: 'a653cf80-fd36-4ae5-b4bf-dd49527c845e',
  accountId,
  phase: 'PENDING_OWNER_CLAIM',
  workspaceId: null,
}
const proof = {
  workspaceId: ownerWorkspace,
  sourceWorkspaceId: ownerWorkspace,
  connectionId: 'conn_b946c00d-692e-4968-bf42-eecaea34a3ac',
  actorRole: 'owner' as const,
  sourceProvider: 'moysklad' as const,
  sourceConnected: true,
  providerAccountId: accountId,
}

describe('MoySklad verified owner claim — no implicit tenant assignment', () => {
  it('uses only the fixed official account identity endpoint and its accountId', () => {
    expect(MOYSKLAD_ACCOUNT_PROOF_URL)
      .toBe('https://api.moysklad.ru/api/remap/1.2/context/employee')
    expect(moyskladAccountFromEmployeeResponse({
      id: 'dbe98704-5354-4201-a96f-40b68392911d',
      accountId: accountId.toUpperCase(),
    })).toBe(accountId)
    for (const invalid of [null, {}, { id: accountId }, { accountId: 1234 },
      { accountId: 'http://attacker.invalid' },
      { accountId: '00000000-0000-0000-0000-000000000000/../secrets' }]) {
      expect(() => moyskladAccountFromEmployeeResponse(invalid))
        .toThrow('MOYSKLAD_VENDOR_OWNER_CLAIM_UNVERIFIED')
    }
  })

  it('allows only exact matching account for an active source in the current owner workspace', () => {
    expect(validateMoyskladOwnerClaim(installation, proof)).toEqual({
      accountId,
      workspaceId: ownerWorkspace,
      connectionId: proof.connectionId,
    })
    expect(() => validateMoyskladOwnerClaim(installation, {
      ...proof, providerAccountId: '00000000-0000-4000-8000-000000000004',
    })).toThrow('MOYSKLAD_VENDOR_OWNER_CLAIM_UNVERIFIED')
  })

  it('rejects another workspace, another role, disconnected source or unrelated system', () => {
    for (const invalid of [
      { ...proof, workspaceId: otherWorkspace },
      { ...proof, sourceWorkspaceId: otherWorkspace },
      { ...proof, actorRole: 'admin' as const },
      { ...proof, actorRole: 'member' as const },
      { ...proof, sourceProvider: 'not-moysklad' as 'moysklad' },
      { ...proof, sourceConnected: false },
      { ...proof, connectionId: 'invalid' },
      { ...proof, workspaceId: 'abcdef' },
    ]) expect(() => validateMoyskladOwnerClaim(installation, invalid))
      .toThrow('MOYSKLAD_VENDOR_OWNER_CLAIM_UNVERIFIED')
  })

  it('never resurrects a vendor grant that is already claimed, revoked, suspended or uninstalled', () => {
    for (const invalid of [
      { ...installation, phase: 'ACTIVE' as const, workspaceId: ownerWorkspace },
      { ...installation, phase: 'SUSPENDED' as const },
      { ...installation, phase: 'UNINSTALLED' as const },
      { ...installation, phase: 'ACTIVE' as const, workspaceId: null },
    ]) expect(() => validateMoyskladOwnerClaim(invalid, proof))
      .toThrow('MOYSKLAD_VENDOR_OWNER_CLAIM_UNVERIFIED')
  })
})
