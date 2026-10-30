import type { WorkspaceAnalysis } from '@aera/semantic-layer'
import { escapeHtml, type Lang } from './telegram-text'

type Insight = WorkspaceAnalysis['insights'][number]
type CacPlanInsight = Insight & { type: 'CAC_PLAN_EXCEEDED' }

const numberLocale = (lang: Lang) => (lang === 'en' ? 'en-GB' : 'ru-RU')

function money(minor: number, currency: string, lang: Lang): string {
  return new Intl.NumberFormat(numberLocale(lang), {
    style: 'currency',
    currency,
    maximumFractionDigits: 0,
  }).format(minor / 100)
}

function date(value: string, lang: Lang): string {
  const [year, month, day] = value.split('-')
  return lang === 'en' ? `${day}/${month}/${year}` : `${day}.${month}.${year}`
}

/** Mature CAC-plan alerts belong to one business period, not to the scheduler's local day. */
export const cacPlanAlertKey = (insight: CacPlanInsight): string => `signal:${insight.id}`

/** Telegram HTML for one mature CAC-plan breach. All values come from the deterministic insight. */
export function composeCacPlanAlert(
  workspaceName: string,
  insight: CacPlanInsight,
  lang: Lang,
): string {
  const p = insight.params
  const channel = escapeHtml(String(p['channel'] ?? ''))
  const currency = String(p['currency'] ?? '')
  const actual = money(Number(p['actualMinor'] ?? 0), currency, lang)
  const target = money(Number(p['targetMinor'] ?? 0), currency, lang)
  const percent = Number(p['percent'] ?? 0).toLocaleString(numberLocale(lang), {
    maximumFractionDigits: 1,
  })
  const threshold = Number(p['threshold'] ?? 0).toLocaleString(numberLocale(lang), {
    maximumFractionDigits: 1,
  })
  const from = date(String(p['periodFrom'] ?? ''), lang)
  const to = date(String(p['periodTo'] ?? ''), lang)
  const count = Number(p['exceededCount'] ?? 1)
  const extra = Math.max(0, count - 1)

  if (lang === 'en') {
    return [
      `<b>🔴 CAC is above plan · ${escapeHtml(workspaceName)}</b>`,
      '',
      `Channel <b>${channel}</b>: <b>${escapeHtml(actual)}</b> vs plan ${escapeHtml(target)} (+${escapeHtml(percent)}%, threshold ${escapeHtml(threshold)}%).`,
      `Period: ${escapeHtml(from)}–${escapeHtml(to)}.${extra ? ` ${extra} more channel${extra === 1 ? '' : 's'} above plan.` : ''}`,
      '',
      '<i>The signal uses a completed mature business period and is sent once for that period. Details in AERA.</i>',
    ].join('\n')
  }

  return [
    `<b>🔴 CAC выше плана · ${escapeHtml(workspaceName)}</b>`,
    '',
    `Канал <b>${channel}</b>: <b>${escapeHtml(actual)}</b> при плане ${escapeHtml(target)} (+${escapeHtml(percent)}%, порог ${escapeHtml(threshold)}%).`,
    `Период: ${escapeHtml(from)}–${escapeHtml(to)}.${extra ? ` Ещё каналов выше плана: ${extra}.` : ''}`,
    '',
    '<i>Сигнал рассчитан по завершённому зрелому бизнес-периоду и отправляется один раз за этот период. Подробности в AERA.</i>',
  ].join('\n')
}
