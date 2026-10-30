import { MemoryAccessPolicyStore } from '@aera/db'
import type { ClientAssessment, ObjectGrant, RecordPermissionSet } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { clientRiskEpisodeKey, composeClientRiskAlert, crmIdentityAccess } from './client-risk'

const grant = (read: ObjectGrant['read']): ObjectGrant => ({
  read,
  create: 'none',
  update: 'none',
  delete: 'none',
  export: 'none',
})

const assessment = (ownerId: string | null, type: 'company' | 'contact' = 'company'):
  ClientAssessment => ({
    ref: { type, id: `${type}-1` },
    name: type === 'company' ? 'ООО Север' : 'Иван Петров',
    ownerId,
    state: 'churn_risk',
    reasons: [{ code: 'low_health', score: 20 }],
    paid: null,
    declinePercent: null,
    renewalDate: null,
    riskKey: 'health',
  })

async function assign(store: MemoryAccessPolicyStore, read: ObjectGrant['read']) {
  const repo = store.forWorkspace('ws')
  const set: RecordPermissionSet = {
    id: `set-${read}`,
    workspaceId: 'ws',
    name: read,
    description: '',
    grants: { '*': grant(read) },
    createdAt: '2026-10-30T12:00:00.000Z',
    updatedAt: '2026-10-30T12:00:00.000Z',
  }
  expect(await repo.saveRecordPermissionSet(set)).toBe('ok')
  expect(
    await repo.setAssignment('member-1', {
      permissionSetId: set.id,
      assignedBy: 'owner-1',
      assignedAt: '2026-10-30T12:00:00.000Z',
    }),
  ).toBe('ok')
}

describe('client risk record access and Telegram privacy', () => {
  it('does not expose records hidden by none/own scopes', async () => {
    const noneStore = new MemoryAccessPolicyStore()
    await assign(noneStore, 'none')
    const noneVisible = await crmIdentityAccess(noneStore, 'ws', 'member-1', 'member')
    expect(noneVisible(assessment('member-1'))).toBe(false)

    const ownStore = new MemoryAccessPolicyStore()
    await assign(ownStore, 'own')
    const ownVisible = await crmIdentityAccess(ownStore, 'ws', 'member-1', 'member')
    expect(ownVisible(assessment('member-1'))).toBe(true)
    expect(ownVisible(assessment('other-user'))).toBe(false)
    expect(ownVisible(assessment(null))).toBe(false)
  })

  it('never prints a private contact name and escapes workspace/company HTML', () => {
    const html = composeClientRiskAlert(
      'Sales <North>',
      [assessment('owner', 'contact'), assessment('owner', 'company')],
      'ru',
    )
    expect(html).toContain('Sales &lt;North&gt;')
    expect(html).toContain('Клиент — физлицо')
    expect(html).not.toContain('Иван Петров')
    expect(html).toContain('ООО Север')
  })

  it('changes the persistent dedupe key between episodes and workspaces', () => {
    const ref = assessment('owner').ref
    const first = clientRiskEpisodeKey('ws-a', ref, 1)
    expect(clientRiskEpisodeKey('ws-a', ref, 1)).toBe(first)
    expect(clientRiskEpisodeKey('ws-a', ref, 2)).not.toBe(first)
    expect(clientRiskEpisodeKey('ws-b', ref, 1)).not.toBe(first)
  })
})
