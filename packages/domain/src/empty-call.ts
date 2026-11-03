/** Empty recordings are labelled before STT/LLM. No summary or lead class is invented. */

export const EMPTY_CALL_REASONS = ['too_short', 'voicemail', 'rings', 'dropped'] as const
export type EmptyCallReason = (typeof EMPTY_CALL_REASONS)[number]

/** Shorter than eight seconds is rings, a hang-up or an answering-machine dump, not a talk. */
export const EMPTY_CALL_MIN_DURATION_MS = 8_000

export type EmptyCallInput = {
  durationMs: number | null
  /** Telephony outcome: answered | missed | voicemail | failed | busy | no_answer */
  outcome: string | null
}

export function classifyEmptyCall(input: EmptyCallInput): EmptyCallReason | null {
  const outcome = input.outcome?.trim().toLowerCase() ?? ''
  if (outcome === 'voicemail') return 'voicemail'
  if (outcome === 'missed' || outcome === 'no_answer') return 'rings'
  if (outcome === 'failed' || outcome === 'busy') return 'dropped'
  if (input.durationMs !== null && input.durationMs < EMPTY_CALL_MIN_DURATION_MS) return 'too_short'
  return null
}

export function emptyShare(received: number, empty: number): number | null {
  if (received < 1) return null
  return empty / received
}

/**
 * WAV duration from the RIFF header (byte rate and data size). Returns null when the
 * container is not a WAV or the header is incomplete — then STT is not skipped on this signal.
 */
export function wavDurationMs(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 44) return null
  const ascii = (start: number, n: number) =>
    String.fromCharCode(...bytes.subarray(start, start + n))
  if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE') return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const byteRate = view.getUint32(28, true)
  if (byteRate < 1) return null
  let offset = 12
  while (offset + 8 <= bytes.byteLength) {
    const id = ascii(offset, 4)
    const size = view.getUint32(offset + 4, true)
    if (id === 'data') return Math.round((size / byteRate) * 1000)
    offset += 8 + size + (size % 2)
  }
  return null
}
