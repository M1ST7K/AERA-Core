import { MemoryAccessPolicyStore, MemoryCrmStore } from '@aera/db'
import { MVP_ENTITLEMENTS, type AiRequestMeter } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  answerChannelQuestion,
  modelTextToPlain,
  modelTextToTelegramHtml,
} from './ask-aera-channel'

describe('Ask answers in chat channels', () => {
  it('renders model text as Telegram HTML and escapes markup', () => {
    expect(modelTextToTelegramHtml('Выручка **120 000 ₽**\n- сделок <5>')).toBe(
      'Выручка <b>120 000 ₽</b>\n• сделок &lt;5&gt;',
    )
  })

  it('renders model text as plain text for MAX', () => {
    expect(modelTextToPlain('## Итог\nВыручка **120 000 ₽**\n- сделок 5')).toBe(
      'Итог\nВыручка 120 000 ₽\n• сделок 5',
    )
  })
})

describe("Ask in chat channels reads the CRM through the member's record scope", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("a restricted admin never gets other owners' deals or raw contact channels in the prompt", async () => {
    const ws = 'ws_channel'
    const at = new Date('2026-11-12T12:00:00.000Z')
    const store = new MemoryTenantStore()
    await store.createWorkspace({
      id: ws,
      name: 'Канал',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
      expectedBusinessSources: 1,
    })
    const crm = new MemoryCrmStore()
    const stamp = at.toISOString()
    await crm.insertPipeline(
      {
        id: 'pl',
        workspaceId: ws,
        name: 'Продажи',
        position: 0,
        isDefault: true,
        archivedAt: null,
        createdAt: stamp,
        updatedAt: stamp,
      },
      [
        {
          id: 'st',
          workspaceId: ws,
          pipelineId: 'pl',
          name: 'Новые',
          position: 0,
          kind: 'open',
          probability: 50,
          forecastCategory: 'pipeline',
          createdAt: stamp,
          updatedAt: stamp,
        },
      ],
      [],
    )
    const base = (id: string, ownerUserId: string) => ({
      id,
      workspaceId: ws,
      ownerUserId,
      properties: {},
      tagIds: [],
      version: 1,
      createdAt: stamp,
      updatedAt: stamp,
      createdBy: null,
      updatedBy: null,
      deletedAt: null,
    })
    for (const [id, name, owner] of [
      ['dl_1', 'Свой заказ', 'usr_me'],
      ['dl_2', 'Чужой заказ', 'usr_other'],
    ] as const)
      await crm.insertRecord(
        {
          ...base(id, owner),
          objectType: 'deal',
          name,
          pipelineId: 'pl',
          stageId: 'st',
          amountMinor: 100_000,
          currency: 'RUB',
          amountSource: 'manual',
          expectedCloseDate: null,
          stageChangedAt: stamp,
          closedAt: null,
        },
        [],
      )
    await crm.insertRecord(
      {
        ...base('ct_1', 'usr_me'),
        objectType: 'contact',
        firstName: 'Пётр',
        lastName: 'Заказчиков',
        email: 'petr@client.ru',
        phone: '+7 916 000-11-22',
        jobTitle: null,
        primaryCompanyId: null,
      },
      [],
    )
    const policies = new MemoryAccessPolicyStore()
    const own = {
      read: 'own',
      create: 'own',
      update: 'own',
      delete: 'none',
      export: 'none',
    } as const
    await policies.forWorkspace(ws).saveRecordPermissionSet({
      id: 'pset',
      workspaceId: ws,
      name: 'Свои',
      description: '',
      grants: { '*': own },
      createdAt: stamp,
      updatedAt: stamp,
    })
    await policies.forWorkspace(ws).setAssignment('usr_me', {
      permissionSetId: 'pset',
      assignedBy: 'usr_owner',
      assignedAt: stamp,
    })
    const prompts: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        prompts.push(String(init.body))
        return Response.json({ choices: [{ message: { content: 'Ответ.' } }] })
      }),
    )
    const usage = {
      limit: 10,
      used: 0,
      remaining: 10,
      periodStart: '2026-11-01T00:00:00.000Z',
      periodEnd: '2026-12-01T00:00:00.000Z',
    }
    const aiRequests: AiRequestMeter = {
      getUsage: async () => usage,
      consume: async () => ({ allowed: true, usage }),
    }
    const result = await answerChannelQuestion({
      model: {
        cloudRu: { apiKey: 'k', fastModel: 'f', qualityModel: 'q' },
        crmReader: crm,
        accessPolicies: policies,
      },
      repo: await store.forWorkspace(ws),
      message: 'Расскажи про заказ и Заказчиков',
      locale: 'ru',
      at,
      actorId: 'usr_me',
      actorRole: 'admin',
      aiRequests,
      frozen: false,
    })
    expect(result.kind).toBe('model')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('Свой заказ')
    expect(prompts[0]).toContain('Пётр Заказчиков')
    expect(prompts[0]).not.toContain('Чужой заказ')
    expect(prompts[0]).not.toContain('petr@client.ru')
    expect(prompts[0]).not.toContain('000-11-22')
  })
})
