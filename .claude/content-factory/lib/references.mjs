// Reference registry and blind calibration (spec §0.1 «Редакционная перезагрузка»). Owner labels, editor notes
// and audience statistics are kept apart; owner_label stays null until the owner answers.
import { createHash } from 'node:crypto'

export const ROUTES = ['curate', 'remix', 'original']
export const OWNER_LABELS = ['forward', 'no_forward']
export const RIGHTS = ['link_only', 'native_repost', 'licensed', 'owned', 'internal_reference']
const REQUIRED = [
  'reference_id',
  'source_url',
  'viewed_at',
  'author',
  'observed_mechanism',
  'rights',
]

export function emptyReferences() {
  return { version: 1, references: [], blindTests: [] }
}

export function addReference(store, ref) {
  const missing = REQUIRED.filter((k) => !ref[k])
  if (missing.length) throw new Error(`REFERENCE_INCOMPLETE ${missing.join(', ')}`)
  if (!/^https:\/\/\S+\/\S+/.test(ref.source_url))
    throw new Error(`REFERENCE_URL must be a post permalink: ${ref.source_url}`)
  if (!RIGHTS.includes(ref.rights)) throw new Error(`REFERENCE_RIGHTS unknown ${ref.rights}`)
  if (store.references.some((r) => r.source_url === ref.source_url)) return false
  store.references.push({
    hypothesis: null,
    actual_performance: null,
    editor_note: null,
    ...ref,
    owner_label: null,
    owner_reason: null,
  })
  return true
}

// Only the owner sets owner_label; editor/agent opinions go to editor_note.
export function labelReference(store, referenceId, label, reason, at) {
  const ref = store.references.find((r) => r.reference_id === referenceId)
  if (!ref) throw new Error(`UNKNOWN_REFERENCE ${referenceId}`)
  if (!OWNER_LABELS.includes(label))
    throw new Error(`OWNER_LABEL must be ${OWNER_LABELS.join('|')}`)
  ref.owner_label = label
  ref.owner_reason = reason ?? null
  ref.labeled_at = at
  return ref
}

// Mix own materials with external references; the shown list carries no authorship, the key is stored separately.
export function blindSet(items, seed) {
  const order = items
    .map((item) => ({
      item,
      k: createHash('sha256').update(`${seed}|${item.id}`).digest('hex'),
    }))
    .sort((a, b) => a.k.localeCompare(b.k))
  // A hash order can put all own items in a row (round 4 did); interleave origins so position gives nothing away.
  const groups = {}
  for (const o of order) (groups[o.item.origin] ??= []).push(o)
  const lists = Object.values(groups).sort((a, b) => b.length - a.length)
  const mixed = []
  while (lists.some((l) => l.length)) for (const l of lists) if (l.length) mixed.push(l.shift())
  order.splice(0, order.length, ...mixed)
  return {
    shown: order.map((o, i) => ({ n: i + 1, file: o.item.file ?? null, url: o.item.url ?? null })),
    key: order.map((o, i) => ({ n: i + 1, id: o.item.id, origin: o.item.origin })),
  }
}

export function patterns(store) {
  const labeled = store.references.filter((r) => r.owner_label)
  const tally = {}
  for (const r of labeled)
    for (const m of [].concat(r.observed_mechanism)) {
      tally[m] ??= { forward: 0, no_forward: 0 }
      tally[m][r.owner_label] += 1
    }
  return { labeled: labeled.length, total: store.references.length, byMechanism: tally }
}
