// Metric snapshots (spec §10). Every value is a finite number or null (= not available);
// a missing metric is never stored as 0. Each snapshot keeps its source, definition and time.

export const WINDOWS = [
  { id: '1-3h', minH: 1, maxH: 3 },
  { id: '24h', minH: 20, maxH: 30 },
  { id: '72h', minH: 66, maxH: 80 },
  { id: '7d', minH: 160, maxH: 190 },
]

export const METRIC_DEFINITIONS = {
  views: 'platform-reported views/plays (definitions differ per platform; never pooled)',
  reach: 'unique accounts reached (Instagram/TikTok)',
  impressions: 'times shown (X via Buffer)',
  likes: 'likes/reactions',
  comments: 'comments/replies',
  shares: 'shares/sends',
  reposts: 'reposts/retweets',
  quotes: 'quote posts',
  saves: 'saves',
  follows: 'follows attributed to the post',
  clicks: 'link/post clicks',
  avgWatchSec: 'average watch time in seconds',
  avgViewPct: 'average percentage viewed',
  engagedViews: 'YouTube engaged views',
  stayedToWatchPct: 'YouTube Shorts stayed to watch (not exposed by Windsor)',
  skipRatePct: 'Instagram reel 3-second skip rate',
  forwards: 'Telegram forwards',
}

export function windowFor(publishedAt, takenAt) {
  const hours = (Date.parse(takenAt) - Date.parse(publishedAt)) / 3600000
  const hit = WINDOWS.find((w) => hours >= w.minH && hours <= w.maxH)
  return { ageHours: Math.round(hours * 10) / 10, window: hit ? hit.id : 'off-window' }
}

export function normalizeSnapshot(input) {
  for (const key of ['platform', 'external_id', 'takenAt', 'source']) {
    if (!input[key]) throw new Error(`snapshot missing ${key}`)
  }
  const metrics = {}
  for (const [name, value] of Object.entries(input.metrics ?? {})) {
    if (!(name in METRIC_DEFINITIONS)) throw new Error(`unknown metric ${name}`)
    if (value === null || value === undefined) metrics[name] = null
    else if (typeof value === 'number' && Number.isFinite(value)) metrics[name] = value
    else throw new Error(`metric ${name} must be a number or null, got ${JSON.stringify(value)}`)
  }
  for (const name of Object.keys(METRIC_DEFINITIONS)) if (!(name in metrics)) metrics[name] = null
  const { window, ageHours } = input.publishedAt
    ? windowFor(input.publishedAt, input.takenAt)
    : { window: 'unknown', ageHours: null }
  return { ...input, metrics, window, ageHours }
}

export function addSnapshot(store, input) {
  const snap = normalizeSnapshot(input)
  const key = `${snap.platform}|${snap.external_id}|${snap.takenAt}`
  if (store.snapshots.some((s) => `${s.platform}|${s.external_id}|${s.takenAt}` === key))
    return { added: false, snap }
  store.snapshots.push(snap)
  return { added: true, snap }
}

export function median(values) {
  const v = values.filter((x) => typeof x === 'number').sort((a, b) => a - b)
  if (!v.length) return null
  const mid = Math.floor(v.length / 2)
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2
}

// Latest snapshot per (platform, external_id, window), then medians per platform/kind/window.
export function summarize(snapshots, ledgerSlots) {
  const byPost = new Map()
  for (const s of snapshots) {
    const key = `${s.platform}|${s.external_id}|${s.window}`
    const prev = byPost.get(key)
    if (!prev || prev.takenAt < s.takenAt) byPost.set(key, s)
  }
  const kindOf = new Map(
    Object.values(ledgerSlots)
      .filter((s) => s.external_id)
      .map((s) => [s.external_id, s.kind]),
  )
  const groups = new Map()
  for (const s of byPost.values()) {
    const kind = kindOf.get(s.external_id) ?? s.kind ?? 'unplanned'
    const key = `${s.platform}|${kind}|${s.window}`
    if (!groups.has(key))
      groups.set(key, { platform: s.platform, kind, window: s.window, posts: [] })
    groups.get(key).posts.push(s)
  }
  return [...groups.values()].map((g) => {
    const names = Object.keys(METRIC_DEFINITIONS).filter((n) =>
      g.posts.some((p) => p.metrics[n] !== null),
    )
    const medians = Object.fromEntries(
      names.map((n) => [n, median(g.posts.map((p) => p.metrics[n]))]),
    )
    const nonNull = Object.fromEntries(
      names.map((n) => [n, g.posts.filter((p) => p.metrics[n] !== null).length]),
    )
    return {
      platform: g.platform,
      kind: g.kind,
      window: g.window,
      n: g.posts.length,
      medians,
      nonNull,
    }
  })
}
