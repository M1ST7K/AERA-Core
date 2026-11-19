import { MemoryAccessPolicyStore, MemoryCrmStore, type CrmStore } from '@aera/db'
import type { CrmContact, CrmDeal, CrmStage, WorkspaceRole } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { askModelCrmReader, crmFactsText } from './ask-aera-crm-facts'

const AT = new Date('2026-11-12T12:00:00.000Z')
const iso = (daysAgo: number) => new Date(AT.getTime() - daysAgo * 86_400_000).toISOString()

const base = (id: string, daysAgo: number) => ({
  id,
  workspaceId: 'ws',
  ownerUserId: 'usr_maria',
  properties: {},
  tagIds: [],
  version: 1,
  createdAt: iso(daysAgo),
  updatedAt: iso(daysAgo),
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
})

const stage = (id: string, name: string, kind: CrmStage['kind'], position: number): CrmStage => ({
  id,
  workspaceId: 'ws',
  pipelineId: 'pl_1',
  name,
  position,
  kind,
  probability: kind === 'open' ? 50 : null,
  forecastCategory: kind === 'won' ? 'closed_won' : kind === 'lost' ? 'closed_lost' : 'pipeline',
  createdAt: iso(90),
  updatedAt: iso(90),
})

const deal = (
  id: string,
  name: string,
  stageId: string,
  amountMinor: number | null,
  daysAgo: number,
  closedDaysAgo: number | null = null,
): CrmDeal => ({
  ...base(id, daysAgo),
  objectType: 'deal',
  name,
  pipelineId: 'pl_1',
  stageId,
  amountMinor,
  currency: 'RUB',
  amountSource: 'manual',
  expectedCloseDate: null,
  stageChangedAt: iso(daysAgo),
  closedAt: closedDaysAgo === null ? null : iso(closedDaysAgo),
})

async function forModel(
  crm: CrmStore,
  role: WorkspaceRole = 'owner',
  policies = new MemoryAccessPolicyStore(),
) {
  const reader = await askModelCrmReader({
    reader: crm,
    policies,
    workspaceId: 'ws',
    actorId: 'usr_maria',
    role,
  })
  if (!reader) throw new Error('expected a CRM reader')
  return reader
}

describe('Ask facts from Aera CRM', () => {
  it('counts every deal in the store and names what the question asks about', async () => {
    const crm = new MemoryCrmStore()
    await crm.insertPipeline(
      {
        id: 'pl_1',
        workspaceId: 'ws',
        name: 'Продажи',
        position: 0,
        isDefault: true,
        archivedAt: null,
        createdAt: iso(90),
        updatedAt: iso(90),
      },
      [
        stage('st_new', 'Новые', 'open', 0),
        stage('st_won', 'Успешно', 'won', 1),
        stage('st_lost', 'Отказ', 'lost', 2),
      ],
      [],
    )
    for (let i = 0; i < 250; i++)
      await crm.insertRecord(deal(`dl_${i}`, `Сделка ${i}`, 'st_new', 10_000, 40), [])
    await crm.insertRecord(deal('dl_oslo', 'Кресла Oslo', 'st_new', 15_300_000, 2), [])
    await crm.insertRecord(deal('dl_won', 'Столы Bergen', 'st_won', 500_000, 20, 3), [])
    await crm.insertRecord(deal('dl_lost', 'Шкафы', 'st_lost', null, 20, 10), [])
    const contact: CrmContact = {
      ...base('ct_olga', 1),
      objectType: 'contact',
      firstName: 'Ольга',
      lastName: 'Смирнова',
      email: 'olga@client.ru',
      phone: null,
      jobTitle: null,
      primaryCompanyId: null,
    } as CrmContact
    await crm.insertRecord(contact, [])

    const text = await crmFactsText({
      reader: await forModel(crm),
      workspaceId: 'ws',
      currency: 'RUB',
      question: 'Что со сделкой Oslo и клиентом Смирнова?',
      at: AT,
      ownerName: async () => 'Мария',
    })
    expect(text).toContain('Open deals: 251, known amount 178 000 ₽')
    expect(text).toContain('- Продажи → Новые: 251 deals')
    expect(text).toContain('Last 7 days: new 1, won 1 for 5 000 ₽, lost 0')
    expect(text).toContain('Last 30 days: new 3, won 1 for 5 000 ₽, lost 1')
    expect(text).toContain('Largest open deals:\n- Кресла Oslo — 153 000 ₽, Новые, Мария')
    // Names and amounts reach the model; the email is masked (owner decision 2026-11-19).
    expect(text).toContain('- client Ольга Смирнова, [email], owner Мария')
    expect(text).not.toContain('olga@client.ru')
  })

  it('says so when the CRM is empty', async () => {
    const text = await crmFactsText({
      reader: await forModel(new MemoryCrmStore()),
      workspaceId: 'ws',
      currency: 'RUB',
      question: '',
      at: AT,
    })
    expect(text).toBe('Aera CRM deals: none yet.')
  })

  it("reads deals only within the actor's permission-set scope", async () => {
    const crm = new MemoryCrmStore()
    await crm.insertPipeline(
      {
        id: 'pl_1',
        workspaceId: 'ws',
        name: 'Продажи',
        position: 0,
        isDefault: true,
        archivedAt: null,
        createdAt: iso(90),
        updatedAt: iso(90),
      },
      [stage('st_new', 'Новые', 'open', 0)],
      [],
    )
    await crm.insertRecord(deal('dl_mine', 'Моя сделка', 'st_new', 10_000, 2), [])
    await crm.insertRecord(
      { ...deal('dl_other', 'Чужая сделка', 'st_new', 900_000, 2), ownerUserId: 'usr_ivan' },
      [],
    )
    const policies = new MemoryAccessPolicyStore()
    const repo = policies.forWorkspace('ws')
    const grant = (read: 'own' | 'none') => ({
      read,
      create: 'own' as const,
      update: 'own' as const,
      delete: 'none' as const,
      export: 'none' as const,
    })
    await repo.saveRecordPermissionSet({
      id: 'pset_own',
      workspaceId: 'ws',
      name: 'Свои',
      description: '',
      grants: { deal: grant('own'), '*': grant('none') },
      createdAt: iso(1),
      updatedAt: iso(1),
    })
    await repo.setAssignment('usr_maria', {
      permissionSetId: 'pset_own',
      assignedBy: 'usr_owner',
      assignedAt: iso(1),
    })
    const scoped = await forModel(crm, 'admin', policies)
    expect(scoped.dealVisibility).toBe('limited')
    const text = await crmFactsText({
      reader: scoped,
      workspaceId: 'ws',
      currency: 'RUB',
      question: 'Чужая',
      at: AT,
    })
    expect(text).toContain('Open deals: 1, known amount 100 ₽')
    expect(text).toContain('Моя сделка')
    expect(text).not.toContain('Чужая сделка')
    // The owner is never limited by a permission set.
    const owner = await forModel(crm, 'owner', policies)
    expect(owner.dealVisibility).toBe('all')

    await repo.saveRecordPermissionSet({
      id: 'pset_own',
      workspaceId: 'ws',
      name: 'Свои',
      description: '',
      grants: { '*': grant('none') },
      createdAt: iso(1),
      updatedAt: iso(1),
    })
    const none = await forModel(crm, 'admin', policies)
    expect(
      await crmFactsText({
        reader: none,
        workspaceId: 'ws',
        currency: 'RUB',
        question: '',
        at: AT,
      }),
    ).toBe("Aera CRM deals: not available with this member's record access.")
  })

  it('refuses a reader bound to another workspace', async () => {
    const reader = await forModel(new MemoryCrmStore())
    await expect(reader.listPipelines('ws_other')).rejects.toThrow('another workspace')
  })
})
