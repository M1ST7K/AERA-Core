import type { MetricKey } from '@aera/metrics'
import type { CatalogMetric, MetricValue } from './metric-catalog'
import { escapeHtml, metricLabel } from './telegram-text'

/**
 * One line of a scheduled metric report (Telegram, MAX, e-mail). The value is the same number the
 * cabinet widget shows; unknown stays «—», money is shown in major units of its currency.
 */

const LABELS: Record<string, { ru: string; en: string }> = {
  'records.customer': { ru: 'Клиенты', en: 'Customers' },
  'records.lead': { ru: 'Заявки', en: 'Leads' },
  'records.opportunity': { ru: 'Сделки', en: 'Deals' },
  'records.booking': { ru: 'Записи клиентов', en: 'Bookings' },
  'records.order': { ru: 'Заказы', en: 'Orders' },
  'records.payment': { ru: 'Платежи', en: 'Payments' },
  'records.external_task': { ru: 'Задачи', en: 'Tasks' },
  'records.staff_member': { ru: 'Сотрудники', en: 'Staff' },
  'records.location': { ru: 'Филиалы', en: 'Locations' },
  'records.communication': { ru: 'Сообщения', en: 'Messages' },
  'web_session.sessions': { ru: 'Визиты', en: 'Visits' },
  'web_session.activeUsers': { ru: 'Посетители', en: 'Visitors' },
  'web_session.engagedSessions': { ru: 'Вовлечённые визиты', en: 'Engaged visits' },
  'web_session.views': { ru: 'Просмотры страниц', en: 'Page views' },
  'web_session.checkouts': { ru: 'Оформления заказа', en: 'Checkouts' },
  'web_session.eventCount': { ru: 'События на сайте', en: 'Site events' },
  'marketing_performance.clicks': { ru: 'Клики по рекламе', en: 'Ad clicks' },
  'marketing_performance.spend': { ru: 'Расходы на рекламу', en: 'Ad spend' },
  'payment.amount.incoming': { ru: 'Поступления', en: 'Incoming payments' },
  'payment.amount.refund': { ru: 'Возвраты денег', en: 'Refunds' },
  'opportunity.expectedValue': { ru: 'Сумма сделок', en: 'Deal amount' },
  'order.expectedValue': { ru: 'Сумма заказов', en: 'Order amount' },
  'booking.expectedValue': { ru: 'Сумма записей', en: 'Booking amount' },
  'crm.open_deals': { ru: 'Открытые сделки', en: 'Open deals' },
  'crm.new_deals': { ru: 'Новые сделки', en: 'New deals' },
  'crm.won_deals': { ru: 'Успешные сделки', en: 'Won deals' },
  'crm.won_amount': { ru: 'Сумма успешных сделок', en: 'Won amount' },
  'crm.lost_deals': { ru: 'Проигранные сделки', en: 'Lost deals' },
  'crm.win_rate': { ru: 'Доля успешных сделок', en: 'Win rate' },
  'products.sku_total': { ru: 'Карточки товаров', en: 'Product cards' },
  'products.sku_active': { ru: 'Товары в продаже', en: 'Active products' },
  'products.stock_units': { ru: 'Остаток на складах', en: 'Stock on hand' },
  'products.stock_value': { ru: 'Стоимость остатков', en: 'Stock value' },
  'products.out_of_stock': { ru: 'Товары без остатка', en: 'Out of stock' },
  'products.reserved_units': { ru: 'В резерве', en: 'Reserved' },
  'products.sold_units': { ru: 'Продано товаров', en: 'Units sold' },
  'products.sales_revenue': { ru: 'Продажи товаров', en: 'Product sales' },
  'products.returned_units': { ru: 'Возвращено товаров', en: 'Units returned' },
  'products.returns_amount': { ru: 'Сумма возвратов товаров', en: 'Returns amount' },
}

export function reportMetricLabel(metric: CatalogMetric, base: string, lang: 'ru' | 'en'): string {
  const label =
    metric.family === 'analysis'
      ? metricLabel(metric.measure as MetricKey, lang)
      : (LABELS[metric.measure]?.[lang] ?? metric.measure)
  const source = metric.family === 'source' && metric.sourceName ? ` · ${metric.sourceName}` : ''
  const currency = metric.currency && metric.currency !== base ? `, ${metric.currency}` : ''
  return `${label}${currency}${source}`
}

export function formatReportValue(
  metric: CatalogMetric,
  value: number | null,
  lang: 'ru' | 'en',
): string {
  if (value === null || !Number.isFinite(value)) return '—'
  const locale = lang === 'ru' ? 'ru-RU' : 'en-US'
  if (metric.unit === 'money') {
    const major = value / 100
    try {
      return new Intl.NumberFormat(locale, {
        style: 'currency',
        currency: metric.currency ?? 'RUB',
        maximumFractionDigits: Math.abs(major) >= 1000 ? 0 : 2,
      }).format(major)
    } catch {
      return `${new Intl.NumberFormat(locale).format(major)} ${metric.currency ?? ''}`.trim()
    }
  }
  if (metric.unit === 'ratio')
    return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(
      value,
    )
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value)
}

export function reportMetricLine(
  metric: CatalogMetric,
  value: MetricValue,
  base: string,
  lang: 'ru' | 'en',
): string {
  const label = escapeHtml(reportMetricLabel(metric, base, lang))
  if (value.value === null) return `${label}: —`
  const shown = escapeHtml(formatReportValue(metric, value.value, lang))
  const previous = value.comparison
  const change =
    metric.periodic && previous !== null && previous !== 0
      ? (value.value - previous) / Math.abs(previous)
      : null
  const tail =
    change === null
      ? ''
      : `  ${change >= 0 ? '+' : '−'}${new Intl.NumberFormat(lang === 'ru' ? 'ru-RU' : 'en-US', { maximumFractionDigits: 1 }).format(Math.abs(change) * 100)} %`
  return `${label}: <b>${shown}</b>${tail}`
}
