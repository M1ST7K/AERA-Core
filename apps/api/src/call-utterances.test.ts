import { describe, expect, it } from 'vitest'
import { finalizeAnalysis } from './call-analysis'
import { checklistFromScript } from './call-script'
import { anchorOf, buildUtterances, scoreChecklist, talkShare } from './call-utterances'
import { docxText } from './work-bytes'

const segments = [
  { start: 0, end: 4, text: 'Добрый день, компания Ромашка, меня зовут Анна.' },
  { start: 4, end: 9, text: 'Здравствуйте, я хотел узнать цену на доставку.' },
  { start: 9, end: 16, text: 'Доставка стоит 500 рублей, при заказе от 3000 бесплатно.' },
  { start: 16, end: 20, text: 'Дороговато, у других дешевле.' },
  { start: 20, end: 26, text: 'Давайте я пришлю вам счёт до пятницы.' },
]
const turns = [
  { i: 0, speaker: 'manager' },
  { i: 1, speaker: 'client' },
  { i: 2, speaker: 'manager' },
  { i: 3, speaker: 'client' },
  { i: 4, speaker: 'manager' },
  { i: 99, speaker: 'client' },
]

describe('call replies by speaker', () => {
  it('labels replies, ignores out-of-range turns and computes talk share', () => {
    const u = buildUtterances(segments, turns)
    expect(u.map((x) => x.speaker)).toEqual(['manager', 'client', 'manager', 'client', 'manager'])
    expect(talkShare(u)).toMatchObject({ managerSeconds: 17, clientSeconds: 9, managerPercent: 65 })
  })

  it('anchors only on quotes the reply really contains', () => {
    const u = buildUtterances(segments, turns)
    expect(anchorOf({ i: 3, quote: 'у других дешевле' }, u)).toMatchObject({
      utterance: 3,
      speaker: 'client',
      start: 16,
    })
    expect(anchorOf({ i: 3, quote: 'скидка 20%' }, u)).toBeNull()
    expect(anchorOf({ i: 7, quote: 'x' }, u)).toBeNull()
    // Old prompt shape: a timestamp maps to the reply that covers it.
    expect(anchorOf({ start: 21, end: 25, quote: 'пришлю вам счёт' }, u)?.utterance).toBe(4)
  })

  it('finalizes a model answer: anchors for outcome, objections and next step', () => {
    const a = finalizeAnalysis(
      {
        summary: 's',
        outcome: 'follow_up',
        outcomeEvidence: { i: 4, quote: 'пришлю вам счёт' },
        objections: [{ text: 'Цена', evidence: { i: 3, quote: 'Дороговато' } }],
        nextStep: { text: 'Счёт до пятницы', evidence: { i: 4, quote: 'invented' } },
        risks: [],
        turns,
      } as never,
      segments,
      null,
    )
    expect(a.outcomeEvidence?.utterance).toBe(4)
    expect(a.objections[0]?.evidence).toMatchObject({ utterance: 3, speaker: 'client' })
    expect(a.nextStep?.evidence).toBeNull()
    expect(a.utterances).toHaveLength(5)
    expect(a.score).toBeNull()
    expect('turns' in a).toBe(false)
  })
})

describe('call standard from a script', () => {
  const script = `Скрипт продаж
Этап 1:
1. Менеджер: представиться и назвать компанию
2. Выяснить потребность клиента
3. Назвать цену доставки
4. Клиент: подтвердить заказ (необязательно)
5. Договориться о следующем шаге с датой`

  it('turns a numbered script into checklist items with expected speakers', () => {
    const items = checklistFromScript(script)
    expect(items.map((i) => [i.text, i.speaker, i.required])).toEqual([
      ['представиться и назвать компанию', 'manager', true],
      ['Выяснить потребность клиента', 'manager', true],
      ['Назвать цену доставки', 'manager', true],
      ['подтвердить заказ', 'client', false],
      ['Договориться о следующем шаге с датой', 'manager', true],
    ])
    expect(checklistFromScript(script)).toEqual(items)
  })

  it('scores a call and flags a phrase said by the wrong side', () => {
    const items = checklistFromScript(script)
    const u = buildUtterances(segments, turns)
    const score = scoreChecklist(
      items,
      [
        { id: items[0]!.id, met: true, i: 0, quote: 'меня зовут Анна' },
        { id: items[1]!.id, met: true, i: 1, quote: 'хотел узнать цену' },
        { id: items[2]!.id, met: true, i: 2, quote: 'Доставка стоит 500 рублей' },
        { id: items[4]!.id, met: true, quote: 'нет такой реплики' },
      ],
      u,
    )
    expect(score.items.map((i) => i.met)).toEqual([true, false, true, null, null])
    expect(score.items[1]?.wrongSpeaker).toBe(true)
    expect(score).toMatchObject({ met: 2, judged: 3, total: 4, percent: 67 })
  })

  it('reads paragraphs and list items from a .docx', async () => {
    // A minimal zip with word/document.xml is enough for the reader.
    const xml =
      '<w:document><w:body><w:p><w:r><w:t>Скрипт</w:t></w:r></w:p><w:p><w:pPr><w:numPr/></w:pPr><w:r><w:t>Назвать цену</w:t></w:r></w:p></w:body></w:document>'
    const { zipStoredForTest } = await import('./work-bytes')
    expect(docxText(zipStoredForTest([['word/document.xml', xml]]))).toBe('Скрипт\n- Назвать цену')
  })
})
