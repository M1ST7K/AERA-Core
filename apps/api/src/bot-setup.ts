import { randomUUID } from 'node:crypto'
import { PINNABLE_KPI_METRIC_KEYS, PINNED_KPI_LIMITS, type Connection } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { MetricKey } from '@aera/metrics'
import {
  selectHomeKpis,
  structurallyUnavailable,
  type WorkspaceAnalysis,
} from '@aera/semantic-layer'
import { withPinnedKpis } from './dashboard-layout'
import { escapeHtml, type Lang } from './telegram-text'

/**
 * First-time setup by a dialog in the bot (feature 10): the user writes «настрой под мою
 * компанию», AERA looks at what is connected, picks the key numbers and the delivery schedule,
 * shows the plan and applies it only after «Применить». Nothing is invented: a number the
 * sources cannot produce is never picked.
 */

export const SETUP_APPLY_CALLBACK = 'setup:apply'
export const SETUP_CANCEL_CALLBACK = 'setup:cancel'

const REQUEST =
  /(настро(й|йте|ить|ишь)|подстро(й|йте|ить)|set\s*up|configure)[^.?!]{0,40}(компани|бизнес|под\s+(меня|нас)|business|company)/i

export function isSetupRequest(text: string): boolean {
  const t = text.trim()
  return t === '/setup' || REQUEST.test(t)
}

export type BusinessProfile = 'commerce' | 'sales' | 'services' | 'general'

export type SetupPlan = {
  profile: BusinessProfile
  kpis: MetricKey[]
  digest: { enabled: true; hour: 9; timeZone: string }
  alerts: boolean
  sources: string[]
}

const PROFILE_KPIS: Record<BusinessProfile, MetricKey[]> = {
  commerce: [
    'verified_paid_revenue',
    'completed_outcomes',
    'avg_verified_revenue_per_completed',
    'repeat_customer_rate',
  ],
  sales: [
    'verified_paid_revenue',
    'expected_revenue',
    'new_intents',
    'lead_to_completed_rate',
    'completed_outcomes',
  ],
  services: ['verified_paid_revenue', 'completed_outcomes', 'cancellation_rate', 'customers'],
  general: [],
}

export function businessProfile(connections: readonly Connection[]): BusinessProfile {
  const active = connections.filter((c) => c.health.status !== 'disconnected')
  const has = (pick: (c: Connection) => boolean) => active.some(pick)
  if (has((c) => c.capabilities.orders)) return 'commerce'
  if (has((c) => c.capabilities.bookings)) return 'services'
  if (has((c) => c.capabilities.opportunities || c.capabilities.leads)) return 'sales'
  return 'general'
}

export function planCompanySetup(
  analysis: Pick<WorkspaceAnalysis, 'connections' | 'workspace'> & {
    current: { metrics: Partial<Record<MetricKey, Parameters<typeof structurallyUnavailable>[0]>> }
  },
): SetupPlan {
  const profile = businessProfile(analysis.connections)
  const pinnable = new Set<string>(PINNABLE_KPI_METRIC_KEYS)
  const kpis: MetricKey[] = []
  for (const key of [...PROFILE_KPIS[profile], ...selectHomeKpis(analysis.connections)]) {
    if (kpis.length >= PINNED_KPI_LIMITS.max) break
    if (!pinnable.has(key) || kpis.includes(key)) continue
    if (structurallyUnavailable(analysis.current.metrics[key])) continue
    // Paid revenue and expected revenue say the same thing twice; keep the stronger one.
    if (key === 'expected_revenue' && kpis.includes('verified_paid_revenue')) continue
    kpis.push(key)
  }
  return {
    profile,
    kpis,
    digest: { enabled: true, hour: 9, timeZone: analysis.workspace.timezone },
    alerts: true,
    sources: analysis.connections
      .filter((c) => c.health.status !== 'disconnected')
      .map((c) => c.displayName)
      .slice(0, 8),
  }
}

const KPI_NAMES: Partial<Record<MetricKey, { ru: string; en: string }>> = {
  verified_paid_revenue: { ru: 'Оплаченная выручка', en: 'Paid revenue' },
  expected_revenue: { ru: 'Ожидаемая выручка', en: 'Expected revenue' },
  completed_outcomes: { ru: 'Успешные сделки и заказы', en: 'Won deals and orders' },
  avg_verified_revenue_per_completed: { ru: 'Средний чек', en: 'Average order value' },
  repeat_customer_rate: { ru: 'Повторные покупатели', en: 'Repeat customers' },
  new_intents: { ru: 'Новые заявки', en: 'New leads' },
  lead_to_completed_rate: { ru: 'Конверсия заявки в продажу', en: 'Lead-to-sale conversion' },
  cancellation_rate: { ru: 'Доля отмен', en: 'Cancellation rate' },
  customers: { ru: 'Клиенты', en: 'Customers' },
  revenue_attribution_coverage: {
    ru: 'Выручка с известным источником',
    en: 'Revenue with a known source',
  },
}

const PROFILE_NAMES: Record<BusinessProfile, { ru: string; en: string }> = {
  commerce: { ru: 'торговля и заказы', en: 'commerce and orders' },
  sales: { ru: 'продажи через CRM', en: 'sales through a CRM' },
  services: { ru: 'услуги и записи', en: 'services and bookings' },
  general: { ru: 'общий', en: 'general' },
}

export function setupPlanText(plan: SetupPlan, lang: Lang): string {
  const ru = lang === 'ru'
  if (plan.sources.length === 0)
    return ru
      ? 'Чтобы настроить AERA под компанию, сначала подключите хотя бы один источник: CRM, магазин, оплаты или рекламу. Откройте приложение и выберите «Подключения».'
      : 'To set AERA up for your company, connect at least one source first: a CRM, a store, payments or ads. Open the app and choose «Integrations».'
  const lines = [
    `<b>${ru ? 'Предлагаю настройку под вашу компанию' : 'Suggested setup for your company'}</b>`,
    `${ru ? 'Тип бизнеса по подключениям' : 'Business type from your sources'}: ${PROFILE_NAMES[plan.profile][lang]}`,
    `${ru ? 'Источники' : 'Sources'}: ${escapeHtml(plan.sources.join(', '))}`,
    '',
    `<b>${ru ? 'Главные показатели' : 'Key numbers'}</b>`,
    ...plan.kpis.map((key) => `• ${KPI_NAMES[key]?.[lang] ?? key}`),
    '',
    `<b>${ru ? 'Расписание' : 'Schedule'}</b>`,
    ru
      ? `• Сводка каждый день в 9:00 (${escapeHtml(plan.digest.timeZone)})`
      : `• Summary every day at 9:00 (${escapeHtml(plan.digest.timeZone)})`,
    ru ? '• Важные сигналы сразу, по мере появления' : '• Important signals as they appear',
    '',
    ru
      ? 'Нажмите «Применить», и показатели появятся в сводке и на главной кабинета. Изменить можно в любой момент.'
      : 'Press «Apply» and these numbers will appear in the summary and on the cabinet home page. You can change them any time.',
  ]
  return lines.join('\n')
}

export async function applyCompanySetup(
  repo: WorkspaceRepository,
  input: {
    userId: string
    plan: SetupPlan
    channel: 'telegram' | 'max'
    at: Date
    setPreferences?: () => Promise<void>
  },
): Promise<void> {
  if (input.plan.kpis.length >= PINNED_KPI_LIMITS.min) {
    const layout = await repo.getDashboardLayout(input.userId, 'overview')
    await repo.saveDashboardLayout(input.userId, {
      ...withPinnedKpis(layout, input.plan.kpis),
      updatedAt: null,
    })
  }
  await input.setPreferences?.()
  await repo.appendAudit({
    id: `audit_${randomUUID()}`,
    actorId: input.userId,
    action: 'bot_setup_applied',
    targetType: 'user',
    targetId: input.userId,
    at: input.at.toISOString(),
    details: {
      channel: input.channel,
      profile: input.plan.profile,
      kpis: input.plan.kpis.join(','),
      origin: 'user',
    },
  })
}

export function setupAppliedText(plan: SetupPlan, lang: Lang): string {
  const ru = lang === 'ru'
  const kpis = plan.kpis.length >= PINNED_KPI_LIMITS.min
  return ru
    ? `Готово. ${kpis ? 'Показатели сохранены, ' : 'Данных пока мало для выбора показателей, '}сводка будет приходить каждый день в 9:00.`
    : `Done. ${kpis ? 'Key numbers are saved, ' : 'Not enough data to pick key numbers yet, '}the summary will arrive every day at 9:00.`
}
