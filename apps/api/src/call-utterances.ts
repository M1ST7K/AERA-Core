/**
 * Call transcript turns (feature 5): each recognised segment is a reply with a speaker
 * (manager / client / unknown), and the outcome, objections, next step and checklist items
 * point at concrete replies. The model only proposes the labels and indexes; this module
 * keeps what the transcript supports: an index out of range or a quote that is not in that
 * reply becomes `null`, never an invented anchor.
 */

export type Speaker = 'manager' | 'client' | 'unknown'
export const SPEAKERS: readonly Speaker[] = ['manager', 'client', 'unknown']

export type Segment = { start: number; end: number; text: string }

export type Utterance = {
  index: number
  start: number
  end: number
  speaker: Speaker
  text: string
}

/** An anchor on one reply; `start`/`end` mirror the older evidence shape for old clients. */
export type Anchor = {
  utterance: number
  speaker: Speaker
  start: number
  end: number
  quote: string
}

export type ChecklistItem = {
  id: string
  text: string
  /** Who is expected to say it. */
  speaker: 'manager' | 'client' | 'any'
  required: boolean
}

export type ChecklistResult = {
  id: string
  text: string
  expectedSpeaker: ChecklistItem['speaker']
  required: boolean
  /** null: the call does not show it either way. */
  met: boolean | null
  anchor: Anchor | null
  /** The phrase was said, but by the other side (e.g. the client named the price, not the manager). */
  wrongSpeaker: boolean
}

export type CallScore = {
  items: ChecklistResult[]
  /** Share of required items met, 0–100; null when no required item could be judged. */
  percent: number | null
  met: number
  judged: number
  total: number
}

export type TalkShare = {
  managerSeconds: number
  clientSeconds: number
  unknownSeconds: number
  /** Manager talk share, 0–100; null when no reply has a known speaker. */
  managerPercent: number | null
}

function asSpeaker(value: unknown): Speaker {
  return value === 'manager' || value === 'client' ? value : 'unknown'
}

const squash = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

export function buildUtterances(segments: readonly Segment[], turns: unknown): Utterance[] {
  const bySegment = new Map<number, Speaker>()
  if (Array.isArray(turns))
    for (const turn of turns) {
      if (!turn || typeof turn !== 'object') continue
      const i = (turn as Record<string, unknown>)['i']
      if (typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < segments.length)
        bySegment.set(i, asSpeaker((turn as Record<string, unknown>)['speaker']))
    }
  return segments.map((segment, index) => ({
    index,
    start: segment.start,
    end: segment.end,
    speaker: bySegment.get(index) ?? 'unknown',
    text: segment.text.trim(),
  }))
}

/**
 * Accepts `{i, quote}` (new) or `{start, end, quote}` (old prompt). The quote must appear in the
 * reply (case and punctuation ignored); a missing quote takes the reply's own text.
 */
export function anchorOf(raw: unknown, utterances: readonly Utterance[]): Anchor | null {
  if (!raw || typeof raw !== 'object' || utterances.length === 0) return null
  const r = raw as Record<string, unknown>
  let index: number | null = null
  if (typeof r['i'] === 'number' && Number.isInteger(r['i'])) index = r['i']
  else if (typeof r['utterance'] === 'number' && Number.isInteger(r['utterance']))
    index = r['utterance']
  else if (typeof r['start'] === 'number') {
    const start = r['start']
    const found = utterances.find((u) => start >= u.start - 0.25 && start < u.end + 0.25)
    index = found ? found.index : null
  }
  if (index === null || index < 0 || index >= utterances.length) return null
  const u = utterances[index]!
  const quote = typeof r['quote'] === 'string' ? r['quote'].trim() : ''
  if (quote && !squash(u.text).includes(squash(quote))) return null
  return {
    utterance: index,
    speaker: u.speaker,
    start: u.start,
    end: u.end,
    quote: (quote || u.text).slice(0, 400),
  }
}

export function talkShare(utterances: readonly Utterance[]): TalkShare {
  const sum = (s: Speaker) =>
    Math.round(
      utterances
        .filter((u) => u.speaker === s)
        .reduce((total, u) => total + Math.max(0, u.end - u.start), 0),
    )
  const managerSeconds = sum('manager')
  const clientSeconds = sum('client')
  const known = managerSeconds + clientSeconds
  return {
    managerSeconds,
    clientSeconds,
    unknownSeconds: sum('unknown'),
    managerPercent: known > 0 ? Math.round((managerSeconds / known) * 100) : null,
  }
}

export function scoreChecklist(
  items: readonly ChecklistItem[],
  raw: unknown,
  utterances: readonly Utterance[],
): CallScore {
  const answers = new Map<string, Record<string, unknown>>()
  if (Array.isArray(raw))
    for (const entry of raw)
      if (entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string')
        answers.set((entry as { id: string }).id, entry as Record<string, unknown>)
  const results = items.map<ChecklistResult>((item) => {
    const answer = answers.get(item.id)
    const anchor = answer ? anchorOf(answer, utterances) : null
    // «Met» needs a reply that proves it; a bare claim without an anchor is not evidence.
    let met: boolean | null =
      answer?.['met'] === false ? false : answer?.['met'] === true ? Boolean(anchor) : null
    if (answer?.['met'] === true && !anchor) met = null
    const wrongSpeaker =
      met === true &&
      anchor !== null &&
      item.speaker !== 'any' &&
      anchor.speaker !== 'unknown' &&
      anchor.speaker !== item.speaker
    if (wrongSpeaker) met = false
    return {
      id: item.id,
      text: item.text,
      expectedSpeaker: item.speaker,
      required: item.required,
      met,
      anchor,
      wrongSpeaker,
    }
  })
  const required = results.filter((r) => r.required)
  const judged = required.filter((r) => r.met !== null)
  const met = judged.filter((r) => r.met === true).length
  return {
    items: results,
    percent: judged.length > 0 ? Math.round((met / judged.length) * 100) : null,
    met,
    judged: judged.length,
    total: required.length,
  }
}

/** The indexed transcript the model sees: one line per reply, nothing else. */
export function indexedTranscript(segments: readonly Segment[]): string {
  return segments.map((s, i) => `[${i}] ${s.text.trim()}`).join('\n')
}
