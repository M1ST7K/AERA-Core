import type { TrackingEvent } from '@aera/connector-aera-tracking'
import { FakeProvider } from './fake-provider'

/** Deterministic PRNG so demo numbers are reproducible across machines and CI. */
function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Channel = {
  utm: TrackingEvent['utm']
  referrer?: string
  clickId?: 'gclid' | 'yclid'
  weight: number
  leadRate: number
  winRate: number
}

const CHANNELS: Channel[] = [
  {
    utm: { source: 'yandex', medium: 'cpc', campaign: 'brand' },
    clickId: 'yclid',
    weight: 30,
    leadRate: 0.12,
    winRate: 0.5,
  },
  {
    utm: { source: 'google', medium: 'cpc', campaign: 'generic' },
    clickId: 'gclid',
    weight: 15,
    leadRate: 0.1,
    winRate: 0.45,
  },
  {
    utm: { source: 'instagram', medium: 'social', campaign: 'reels' },
    weight: 15,
    leadRate: 0.15,
    winRate: 0.2,
  },
  { utm: {}, weight: 20, leadRate: 0.08, winRate: 0.5 },
  {
    utm: { source: 'newsletter', medium: 'email', campaign: 'autumn' },
    weight: 10,
    leadRate: 0.16,
    winRate: 0.55,
  },
  { utm: {}, referrer: 'https://partner.example/', weight: 10, leadRate: 0.1, winRate: 0.45 },
]

export type DemoDataset = {
  crm: FakeProvider
  commerce: FakeProvider
  booking: FakeProvider
  tracking: TrackingEvent[]
  siteKey: string
}

export type DemoOptions = { now: Date; days?: number; seed?: number }

/**
 * Fictional multi-source business ("Северный Свет — демо"). Demonstrates: three business
 * sources, cross-source linking, expected-vs-paid conflicts, refunds, a currency mismatch,
 * unattributed offline leads, an unmapped native status and a recent cancellation spike.
 */
export function buildDemoDataset({ now, days = 60, seed = 20260924 }: DemoOptions): DemoDataset {
  const rand = mulberry32(seed)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!
  const chance = (p: number) => rand() < p
  const between = (min: number, max: number) => Math.round(min + rand() * (max - min))
  const siteKey = 'demo-site'

  const crm = new FakeProvider({ accountName: 'Продажи — Центральный офис', pageSize: 200 })
  const commerce = new FakeProvider({ accountName: 'Заказы и оплаты', pageSize: 200 })
  const booking = new FakeProvider({ accountName: 'Записи — Филиал «Север»', pageSize: 200 })
  for (const p of [crm, commerce, booking]) p.issueToken('demo-token')

  const tracking: TrackingEvent[] = []
  const totalWeight = CHANNELS.reduce((s, c) => s + c.weight, 0)
  const pickChannel = () => {
    let r = rand() * totalWeight
    for (const c of CHANNELS) if ((r -= c.weight) <= 0) return c
    return CHANNELS[0]!
  }

  const dayMs = 86_400_000
  const start = now.getTime() - days * dayMs
  const iso = (ms: number) => new Date(Math.min(ms, now.getTime() - 60_000)).toISOString()
  let n = 0
  const id = (prefix: string) => `${prefix}${String((n += 1)).padStart(5, '0')}`
  let usdPlaced = false
  const contacts: string[] = []
  const clients: string[] = []
  const reuse = (pool: string[], p: number, create: () => string) => {
    if (pool.length > 10 && chance(p)) return { id: pick(pool), fresh: false }
    const fresh = create()
    pool.push(fresh)
    return { id: fresh, fresh: true }
  }

  for (const service of ['Диагностика', 'Базовый пакет', 'Расширенный пакет']) {
    booking.upsert('service', service, { label: service }, { webhook: false, at: iso(start) })
  }
  for (const specialist of ['Специалист 1', 'Специалист 2', 'Специалист 3']) {
    booking.upsert(
      'specialist',
      specialist,
      { label: specialist },
      { webhook: false, at: iso(start) },
    )
  }
  booking.upsert('branch', 'north', { label: 'Филиал «Север»' }, { webhook: false, at: iso(start) })
  commerce.upsert('product', 'SKU-1', { label: 'Пакет услуг' }, { webhook: false, at: iso(start) })

  for (let day = 0; day < days; day += 1) {
    const dayStart = start + day * dayMs
    const recent = day >= days - 30
    const sessions = between(22, 32)

    for (let s = 0; s < sessions; s += 1) {
      const at = dayStart + between(8, 21) * 3_600_000 + between(0, 3_599) * 1_000
      const channel = pickChannel()
      const sessionId = `s_${id('')}_${Math.floor(rand() * 1e6).toString(36)}`
      const base: TrackingEvent = {
        site_key: siteKey,
        aera_session_id: sessionId,
        event_id: id('ev'),
        type: 'page_view',
        occurred_at: iso(at),
        landing_page: pick(['/', '/prices', '/services', '/promo']),
        ...(channel.referrer ? { referrer: channel.referrer } : {}),
        ...(channel.utm && Object.keys(channel.utm).length ? { utm: channel.utm } : {}),
        ...(channel.clickId
          ? { click_ids: { [channel.clickId]: `${channel.clickId}_${sessionId}` } }
          : {}),
      }
      tracking.push(base)
      if (!chance(channel.leadRate)) continue

      const aeraLeadId = `al_${sessionId}`
      tracking.push({
        ...base,
        event_id: id('ev'),
        type: 'form_submit',
        occurred_at: iso(at + 180_000),
        aera_lead_id: aeraLeadId,
      })

      // ~15% of form integrations drop the lead id: verified outcomes, but unattributed.
      const keepsLeadId = chance(0.85)
      if (chance(0.35)) {
        createBooking(at + 600_000, keepsLeadId ? aeraLeadId : undefined, recent)
      } else {
        createCrmChain(
          at + 600_000,
          keepsLeadId ? aeraLeadId : undefined,
          channel.winRate * (recent ? 0.85 : 1),
        )
      }
    }

    // Offline demand (phone, walk-in) — real outcomes with no digital attribution.
    if (chance(0.6)) createCrmChain(dayStart + between(9, 19) * 3_600_000, undefined, 0.5)
    if (chance(0.4)) createStandaloneOrder(dayStart + between(10, 20) * 3_600_000)
    for (let k = between(0, 2); k > 0; k -= 1) {
      createBooking(dayStart + between(9, 19) * 3_600_000, undefined, recent)
    }
  }

  function createCrmChain(at: number, aeraLeadId: string | undefined, winRate: number) {
    const contact = reuse(contacts, 0.18, () => id('C'))
    const contactId = contact.id
    const leadId = id('L')
    if (contact.fresh)
      crm.upsert(
        'contact',
        contactId,
        { label: `Клиент ${contactId}` },
        { webhook: false, at: iso(at) },
      )
    const qualified = chance(0.72)
    crm.upsert(
      'lead',
      leadId,
      {
        status: qualified ? 'qualified' : pick(['incoming', 'rejected']),
        contact_id: contactId,
        ...(aeraLeadId ? { aera_lead_id: aeraLeadId } : {}),
      },
      { webhook: false, at: iso(at) },
    )
    if (!qualified || !chance(0.85)) return

    const dealId = id('D')
    const price = between(15, 90) * 1_000_00
    const r = rand()
    const status =
      r < winRate ? 'won' : r < winRate + 0.25 ? 'lost' : pick(['new', 'negotiation', 'contract'])
    const dealAt = at + between(1, 5) * dayMs
    crm.upsert(
      'deal',
      dealId,
      {
        status,
        price,
        currency: 'RUB',
        contact_id: contactId,
        lead_id: leadId,
        ...(aeraLeadId ? { aera_lead_id: aeraLeadId } : {}),
      },
      { webhook: false, at: iso(dealAt) },
    )
    if (status !== 'won' || !chance(0.92)) return

    const orderAt = dealAt + between(0, 2) * dayMs
    const discounted = chance(0.12)
    const sum = discounted ? Math.round(price * 0.9) : price
    const outcome = rand()
    const state = outcome < 0.06 ? 'RETURNED' : outcome < 0.16 ? 'SHIPPED' : 'DONE'
    createOrder(orderAt, contactId, sum, state, dealId)
  }

  function createStandaloneOrder(at: number) {
    createOrder(at, id('C'), between(3, 25) * 1_000_00, chance(0.85) ? 'DONE' : 'CANCELLED')
  }

  function createOrder(
    at: number,
    customerRef: string,
    sum: number,
    state: string,
    dealId?: string,
  ) {
    const counterpartyId = `CP-${customerRef}`
    const orderId = id('O')
    // One foreign-currency order in the older half demonstrates CURRENCY_MISMATCH handling.
    const currency =
      !usdPlaced && at < now.getTime() - 35 * dayMs && chance(0.05)
        ? ((usdPlaced = true), 'USD')
        : 'RUB'
    const amount = currency === 'USD' ? Math.round(sum / 90) : sum
    commerce.upsert(
      'counterparty',
      counterpartyId,
      { label: `Контрагент ${customerRef}` },
      { webhook: false, at: iso(at) },
    )
    commerce.upsert(
      'order',
      orderId,
      {
        state,
        sum: amount,
        currency,
        counterparty_id: counterpartyId,
        product_id: 'SKU-1',
        ...(dealId ? { external_code: dealId } : {}),
      },
      { webhook: false, at: iso(at) },
    )
    if (state === 'CANCELLED' || (state === 'SHIPPED' && chance(0.5))) return
    const paidAt = at + between(0, 1) * dayMs
    commerce.upsert(
      'payment_in',
      id('P'),
      {
        sum: amount,
        currency,
        order_id: orderId,
        counterparty_id: counterpartyId,
        confirmed: true,
      },
      { webhook: false, at: iso(paidAt) },
    )
    if (state === 'RETURNED') {
      commerce.upsert(
        'payment_out',
        id('R'),
        {
          sum: amount,
          currency,
          order_id: orderId,
          counterparty_id: counterpartyId,
          confirmed: true,
        },
        { webhook: false, at: iso(paidAt + 3 * dayMs) },
      )
    }
  }

  function createBooking(at: number, aeraLeadId: string | undefined, recent: boolean) {
    const client = reuse(clients, 0.3, () => id('K'))
    const clientId = client.id
    if (client.fresh)
      booking.upsert(
        'client',
        clientId,
        { label: `Клиент ${clientId}` },
        { webhook: false, at: iso(at) },
      )
    const lastWeek = at > now.getTime() - 7 * dayMs
    const cancelRate = lastWeek ? 0.32 : recent ? 0.14 : 0.12
    const r = rand()
    const status =
      r < cancelRate
        ? 'cancelled'
        : r < cancelRate + 0.05
          ? 'no_show'
          : r < cancelRate + 0.08
            ? 'waitlisted'
            : at > now.getTime() - 2 * dayMs
              ? 'confirmed'
              : 'arrived'
    booking.upsert(
      'appointment',
      id('A'),
      {
        status,
        price: between(25, 60) * 100_00,
        currency: 'RUB',
        client_id: clientId,
        service_id: pick(['Диагностика', 'Базовый пакет', 'Расширенный пакет']),
        specialist_id: pick(['Специалист 1', 'Специалист 2', 'Специалист 3']),
        branch_id: 'north',
        ...(aeraLeadId ? { aera_lead_id: aeraLeadId } : {}),
      },
      { webhook: false, at: iso(at + between(1, 4) * dayMs) },
    )
  }

  return { crm, commerce, booking, tracking, siteKey }
}
