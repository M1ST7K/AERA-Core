import type { BookingPage, CalendarEvent } from '@aera/db'

/** A system letter with an optional calendar invite (sent from the AERA address). */
export type BookingLetter = {
  workspaceId: string
  to: string
  replyTo?: string
  subject: string
  text: string
  calendar?: { method: 'REQUEST' | 'CANCEL'; ics: string }
}

export type BookingNotifier = (letter: BookingLetter) => Promise<void>

type Party = { name: string; email: string }

export const icsStamp = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d{3}/, '')

export const icsEscape = (value: string) =>
  value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')

const quoted = (value: string) => `"${value.replace(/["\r\n]/g, ' ').slice(0, 120)}"`

/** RFC 5545 §3.1: lines longer than 75 octets continue on the next line after a space. */
export function icsFold(line: string): string {
  const out: string[] = []
  let current = ''
  let size = 0
  for (const char of line) {
    const bytes = Buffer.byteLength(char, 'utf8')
    if (size + bytes > (out.length ? 74 : 75)) {
      out.push(current)
      current = ''
      size = 0
    }
    current += char
    size += bytes
  }
  out.push(current)
  return out.join('\r\n ')
}

/** One-event calendar file Google, Outlook, Apple and Yandex calendars all accept. */
export function bookingIcs(input: {
  event: CalendarEvent
  method: 'REQUEST' | 'CANCEL'
  organizer: Party
  attendee: Party
  summary: string
  description: string
  now: string
}): string {
  const { event, method } = input
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Aera Platform//Booking//RU',
    'CALSCALE:GREGORIAN',
    `METHOD:${method}`,
    'BEGIN:VEVENT',
    `UID:${event.id}@aera-platform.ru`,
    `DTSTAMP:${icsStamp(input.now)}`,
    `DTSTART:${icsStamp(event.startsAt)}`,
    `DTEND:${icsStamp(event.endsAt)}`,
    `SEQUENCE:${method === 'CANCEL' ? 1 : 0}`,
    `STATUS:${method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
    `SUMMARY:${icsEscape(input.summary)}`,
    `DESCRIPTION:${icsEscape(input.description)}`,
    ...(event.location ? [`LOCATION:${icsEscape(event.location)}`] : []),
    `ORGANIZER;CN=${quoted(input.organizer.name)}:mailto:${input.organizer.email}`,
    `ATTENDEE;CN=${quoted(input.attendee.name)};ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=FALSE:mailto:${input.attendee.email}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ]
  return `${lines.map(icsFold).join('\r\n')}\r\n`
}

/** «четверг, 13 ноября, 10:00–10:30 (Москва)» in the booking page's time zone. */
export function bookingWhen(event: CalendarEvent, timeZone: string): string {
  const day = new Intl.DateTimeFormat('ru-RU', {
    timeZone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(new Date(event.startsAt))
  const time = (iso: string) =>
    new Intl.DateTimeFormat('ru-RU', { timeZone, hour: '2-digit', minute: '2-digit' }).format(
      new Date(iso),
    )
  const city = timeZone.split('/').pop()?.replace(/_/g, ' ') ?? timeZone
  const label = city === 'Moscow' ? 'Москва' : city
  return `${day}, ${time(event.startsAt)}–${time(event.endsAt)} (${label})`
}

/**
 * Calendly/HubSpot behaviour: the guest gets a confirmation with the invite, the manager gets a
 * note with the guest's details and the same invite. Cancelling sends the guest a cancel.
 */
export function bookingLetters(input: {
  kind: 'booked' | 'cancelled'
  page: Pick<BookingPage, 'workspaceId' | 'title' | 'timezone'>
  event: CalendarEvent
  host: Party
  company: string
  cabinetUrl: string | null
  now: string
}): BookingLetter[] {
  const { event, page, host } = input
  if (!event.guestEmail) return []
  const guest: Party = { name: event.guestName ?? event.guestEmail, email: event.guestEmail }
  const when = bookingWhen(event, page.timezone)
  // A one-person workspace is often named after its owner; say it once.
  const company = input.company && input.company !== host.name ? input.company : ''
  const by = `${host.name}${company ? `, ${company}` : ''}`
  const summary = `${page.title} · ${by}`
  const method = input.kind === 'booked' ? 'REQUEST' : 'CANCEL'
  const guestIcs = bookingIcs({
    event,
    method,
    organizer: host,
    attendee: guest,
    summary,
    description: input.kind === 'booked' ? `Кто проведёт: ${by}.` : 'Встреча отменена.',
    now: input.now,
  })
  if (input.kind === 'cancelled')
    return [
      {
        workspaceId: page.workspaceId,
        to: guest.email,
        replyTo: host.email,
        subject: `Встреча отменена: ${page.title}`,
        text: [
          `Здравствуйте, ${guest.name}!`,
          '',
          `Встреча «${page.title}» (${when}) отменена.`,
          'Чтобы выбрать другое время, ответьте на это письмо.',
        ].join('\n'),
        calendar: { method, ics: guestIcs },
      },
    ]
  const details = [
    `Имя: ${guest.name}`,
    `Почта: ${guest.email}`,
    ...(event.guestPhone ? [`Телефон: ${event.guestPhone}`] : []),
    ...(event.notes ? [`Комментарий: ${event.notes}`] : []),
  ]
  return [
    {
      workspaceId: page.workspaceId,
      to: guest.email,
      replyTo: host.email,
      subject: `Встреча подтверждена: ${page.title}, ${when}`,
      text: [
        `Здравствуйте, ${guest.name}!`,
        '',
        `Вы записаны на «${page.title}».`,
        `Кто проведёт: ${by}.`,
        `Когда: ${when}.`,
        '',
        'Приглашение в календарь во вложении.',
        'Чтобы перенести или отменить встречу, просто ответьте на это письмо.',
      ].join('\n'),
      calendar: { method, ics: guestIcs },
    },
    {
      workspaceId: page.workspaceId,
      to: host.email,
      replyTo: guest.email,
      subject: `Новая запись: ${guest.name}, ${when}`,
      text: [
        `Новая запись на «${page.title}»: ${guest.name}.`,
        `Когда: ${when}.`,
        '',
        ...details,
        ...(input.cabinetUrl ? ['', `Календарь: ${input.cabinetUrl}`] : []),
      ].join('\n'),
      calendar: {
        method,
        ics: bookingIcs({
          event,
          method,
          organizer: host,
          attendee: guest,
          summary: `${page.title}: ${guest.name}`,
          description: details.join('\n'),
          now: input.now,
        }),
      },
    },
  ]
}
