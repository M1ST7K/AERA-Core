import { MemoryCrmStore } from '@aera/db'
import type { CrmContact, CrmDeal, CrmStage } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { crmFactsText } from './ask-aera-crm-facts'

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
      reader: crm,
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
    expect(text).toContain('- client Ольга Смирнова, olga@client.ru, owner Мария')
  })

  it('says so when the CRM is empty', async () => {
    const text = await crmFactsText({
      reader: new MemoryCrmStore(),
      workspaceId: 'ws',
      currency: 'RUB',
      question: '',
      at: AT,
    })
    expect(text).toBe('Aera CRM deals: none yet.')
  })
})
