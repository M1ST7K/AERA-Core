// Week-1 report (spec §11). Deterministic for a given asOf: re-running the report with the same
// registries produces the same file, so reruns update one document instead of creating copies.
import { summarize } from './metrics.mjs'

const fmt = (v) => (v === null || v === undefined ? '—' : String(Math.round(v * 100) / 100))

function stage(asOf) {
  if (asOf >= '2026-12-13T16:00:00Z') return 'итоговый (7 дней после последнего эпизода)'
  if (asOf >= '2026-12-09T16:00:00Z') return 'промежуточный (72 часа после последнего эпизода)'
  return 'предварительный (последние публикации не набрали 24/72 часа)'
}

export function buildReport({ ledger, metrics, plan, config, notes, asOf }) {
  const from = plan.window.start ?? plan.window.from
  const to =
    asOf.slice(0, 10) < (plan.window.end ?? plan.window.to)
      ? asOf.slice(0, 10)
      : (plan.window.end ?? plan.window.to)
  const slots = Object.values(ledger.slots).filter((s) => s.date >= from && s.date <= to)
  const isV7 = plan.version === 'V7'
  const lines = []
  lines.push(
    isV7 ? `# AERA Media V7 — отчёт ${from} – ${to}` : '# AERA — отчёт первой недели контент-теста',
    '',
  )
  lines.push(
    `Статус отчёта: **${stage(asOf)}**. Данные на ${asOf}. Часовой пояс слотов: ${config.timezone.value} (${config.timezone.status}).`,
    '',
  )
  lines.push(
    'Неизвестное значение — «—» (null), не ноль. Метрики разных платформ не суммируются.',
    '',
  )

  lines.push('## 1. Исполнение: план / факт', '')
  lines.push(
    '| Канал | Слотов | published | scheduled | failed | skipped | не начато |',
    '|---|---|---|---|---|---|---|',
  )
  const channels = [...new Set(slots.map((s) => s.channel))].sort()
  for (const ch of channels) {
    const g = slots.filter((s) => s.channel === ch)
    const c = (st) => g.filter((s) => s.state === st).length
    const open = g.filter(
      (s) => !['published', 'scheduled', 'failed', 'skipped'].includes(s.state),
    ).length
    lines.push(
      `| ${ch} | ${g.length} | ${c('published')} | ${c('scheduled')} | ${c('failed')} | ${c('skipped')} | ${open} |`,
    )
  }
  const shortHours = config.xThreadsActiveHours.start
  if (!shortHours && !isV7)
    lines.push(
      '',
      'X/Threads: 30-минутная сетка не построена — часы активности не подтверждены владельцем.',
    )
  const episodes = isV7
    ? plan.items
        .filter((i) => ['video30', 'video30_extra', 'premiere120'].includes(i.kind) && i.date <= to)
        .map((i) => ({ episode_id: i.content_id, date: i.date, time: i.time, title: i.title }))
    : plan.episodes
  lines.push(
    '',
    isV7 ? '### Видео (30 с и ORIGINALS)' : '### Эпизоды сериала',
    '',
    '| episode_id | Дата/время | Название | Reels | TikTok | Shorts |',
    '|---|---|---|---|---|---|',
  )
  for (const ep of episodes) {
    const cell = (p) => {
      const s = ledger.slots[`${p}@${ep.date}T${ep.time}`]
      if (!s) return '—'
      return s.state === 'published' ? `[✓](${s.url ?? '#'})` : s.state
    }
    lines.push(
      `| ${ep.episode_id} | ${ep.date} ${ep.time} | ${ep.title} | ${cell('instagram_reels')} | ${cell('tiktok')} | ${cell('youtube_shorts')} |`,
    )
  }
  const problems = slots.filter((s) => ['failed', 'skipped'].includes(s.state))
  if (problems.length) {
    lines.push('', '### Пропуски и сбои', '')
    for (const s of problems)
      lines.push(`- ${s.slot_id}: ${s.state} — ${s.reason ?? 'причина не записана'}`)
  }

  lines.push('', '## 2. Результаты на одинаковых окнах возраста', '')
  const all = summarize(metrics.snapshots, ledger.slots).filter((g) => g.window !== 'off-window')
  const summary = all.filter((g) => g.kind !== 'baseline')
  const baseline = all.filter((g) => g.kind === 'baseline')
  if (!summary.length) lines.push('Снимков метрик в окнах 1–3 ч / 24 ч / 72 ч / 7 д пока нет.')
  else {
    lines.push('| Платформа | Тип | Окно | n | Медианы (n с данными) |', '|---|---|---|---|---|')
    for (const g of summary.sort((a, b) =>
      `${a.platform}${a.kind}${a.window}`.localeCompare(`${b.platform}${b.kind}${b.window}`),
    )) {
      const m =
        Object.entries(g.medians)
          .map(([k, v]) => `${k} ${fmt(v)} (${g.nonNull[k]})`)
          .join('; ') || '—'
      lines.push(`| ${g.platform} | ${g.kind} | ${g.window} | ${g.n} | ${m} |`)
    }
    lines.push(
      '',
      'Выборка мала: 21 ролик — разведочный тест, не доказательство причинности. Одинаковый ролик на трёх площадках — не три независимых эксперимента.',
    )
  }
  if (baseline.length) {
    lines.push('', '### Базовая линия до теста (посты 26–27.11, не входят в неделю)', '')
    lines.push('| Платформа | Окно | n | Медианы (n с данными) |', '|---|---|---|---|')
    for (const g of baseline) {
      const m = Object.entries(g.medians)
        .map(([k, v]) => `${k} ${fmt(v)} (${g.nonNull[k]})`)
        .join('; ')
      lines.push(`| ${g.platform} | ${g.window} | ${g.n} | ${m} |`)
    }
  }

  const sections = [
    ['3. Разбор сериала', 'series'],
    ['4. Разбор X/Threads', 'shorts'],
    ['5. Утро и вечерний юмор', 'static'],
    ['6. Креативная база', 'creative'],
    ['7. Экономика', 'economics'],
    ['8. Решения KEEP / IMPROVE / TEST / STOP', 'decisions'],
    ['9. План экспериментов второй недели', 'experiments'],
    ['Предложение владельцу', 'proposal'],
  ]
  for (const [title, key] of sections) {
    lines.push('', `## ${title}`, '')
    lines.push(
      notes?.[key] ??
        '_Заполняет агент `analyst` по фактическим данным; без данных раздел остаётся пустым, выводы не придумываются._',
    )
  }
  return lines.join('\n') + '\n'
}
