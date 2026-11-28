// Slot grid of the week-1 test (spec §1, §2.1–2.3). Local wall-clock times are converted to UTC
// with the configured IANA timezone; the grid never invents X/Threads hours.

export const VIDEO_PLATFORMS = ['instagram_reels', 'tiktok', 'youtube_shorts']
export const STATIC_CHANNELS = ['telegram', 'instagram']
export const SHORT_CHANNELS = ['x', 'threads']

function offsetMinutes(timeZone, utcMs) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs))
  const get = (type) => Number(parts.find((p) => p.type === type).value)
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  )
  return Math.round((asUtc - utcMs) / 60000)
}

export function localToUtc(date, time, timeZone) {
  const [y, m, d] = date.split('-').map(Number)
  const [hh, mm] = time.split(':').map(Number)
  const guess = Date.UTC(y, m - 1, d, hh, mm)
  let utc = guess - offsetMinutes(timeZone, guess) * 60000
  utc = guess - offsetMinutes(timeZone, utc) * 60000
  return new Date(utc).toISOString().replace('.000Z', 'Z')
}

export function slotId(channel, date, time) {
  return `${channel}@${date}T${time}`
}

function slotTimes(start, end, step = 60) {
  const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5))
  const out = []
  for (let t = toMin(start); t <= toMin(end); t += step) {
    out.push(`${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`)
  }
  return out
}

export function buildSlots(plan, config) {
  const tz = config.timezone.value
  const slots = []
  for (const ep of plan.episodes) {
    for (const platform of VIDEO_PLATFORMS) {
      slots.push({
        slot_id: slotId(platform, ep.date, ep.time),
        channel: platform,
        kind: 'video',
        date: ep.date,
        localTime: ep.time,
        dueAt: localToUtc(ep.date, ep.time, tz),
        episode_id: ep.episode_id,
        content_id: ep.episode_id,
        requiresImage: false,
        requiresCover: true,
      })
    }
  }
  const pre = plan.prelaunch ?? { static: [], shortDays: [] }
  for (const item of [...plan.static, ...pre.static]) {
    for (const channel of STATIC_CHANNELS) {
      slots.push({
        slot_id: slotId(channel, item.date, item.time),
        channel,
        kind: item.kind,
        date: item.date,
        localTime: item.time,
        dueAt: localToUtc(item.date, item.time, tz),
        content_id: item.content_id,
        requiresImage: true,
        humor: item.kind === 'evening',
      })
    }
  }
  const { start, end } = config.xThreadsActiveHours
  if (start && end) {
    const days = [...new Set([...pre.shortDays, ...plan.static.map((s) => s.date)])]
    for (const date of days) {
      for (const time of slotTimes(start, end, config.xThreadsActiveHours.stepMinutes ?? 60)) {
        for (const channel of SHORT_CHANNELS) {
          slots.push({
            slot_id: slotId(channel, date, time),
            channel,
            kind: 'short',
            date,
            localTime: time,
            dueAt: localToUtc(date, time, tz),
            content_id: null,
            requiresImage: true,
            humor: null,
          })
        }
      }
    }
  }
  const from = pre.from ?? ''
  return slots
    .filter((s) => s.dueAt >= from)
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.slot_id.localeCompare(b.slot_id))
}

export function scheduleBlockers(config) {
  const blockers = []
  if (config.timezone.status !== 'confirmed')
    blockers.push(`timezone ${config.timezone.value} is ${config.timezone.status}`)
  if (!config.xThreadsActiveHours.start && !config.activePlan)
    blockers.push('X/Threads active hours unknown: 30-minute slots not generated')
  if (!config.channels.telegram.publish.length) blockers.push('Telegram: no publishing integration')
  if (!config.workbook.sha256) blockers.push('Excel workbook unavailable: episode scripts missing')
  const video = config.production?.video
  if (video?.access?.startsWith('not reachable'))
    blockers.push(`video: ${video.tool} from ${video.from} — ${video.access}`)
  return blockers
}

// V7 media plan (owner 28.11): posts 10:00/18:00, 30-second videos 13:00 (+16:00 conditional), films 19:30.
// Each item becomes one slot per channel; channels on legal hold get slots that the gate keeps closed.
const V7_KIND = {
  morning: 'post',
  evening: 'post',
  video30: 'video30',
  video30_extra: 'video30',
  premiere120: 'premiere120',
}
export function buildSlotsV7(plan, config) {
  const tz = config.timezone.value
  const slots = []
  for (const item of plan.items) {
    const group = V7_KIND[item.kind]
    for (const channel of config.v7Channels[group] ?? []) {
      const isVideo = group !== 'post'
      slots.push({
        slot_id: slotId(channel, item.date, item.time),
        channel,
        kind: isVideo ? 'video' : item.kind,
        planKind: item.kind,
        date: item.date,
        localTime: item.time,
        dueAt: localToUtc(item.date, item.time, tz),
        content_id: item.content_id,
        requiresImage: !isVideo,
        requiresCover: isVideo,
        conditional: item.kind === 'video30_extra',
        humor: null,
      })
    }
  }
  return slots.sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.slot_id.localeCompare(b.slot_id))
}
