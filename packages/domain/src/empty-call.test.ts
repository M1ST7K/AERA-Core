import { describe, expect, it } from 'vitest'
import { classifyEmptyCall, emptyShare, wavDurationMs } from './empty-call'

describe('classifyEmptyCall', () => {
  it('labels voicemail, rings and dropped calls from telephony, before any STT', () => {
    expect(classifyEmptyCall({ durationMs: 60_000, outcome: 'voicemail' })).toBe('voicemail')
    expect(classifyEmptyCall({ durationMs: null, outcome: 'missed' })).toBe('rings')
    expect(classifyEmptyCall({ durationMs: 0, outcome: 'failed' })).toBe('dropped')
    expect(classifyEmptyCall({ durationMs: 3_000, outcome: 'answered' })).toBe('too_short')
    expect(classifyEmptyCall({ durationMs: 12_000, outcome: 'answered' })).toBeNull()
    expect(classifyEmptyCall({ durationMs: null, outcome: 'answered' })).toBeNull()
  })

  it('keeps the empty share unknown when nothing arrived, never 0/0', () => {
    expect(emptyShare(0, 0)).toBeNull()
    expect(emptyShare(4, 1)).toBe(0.25)
  })
})

describe('wavDurationMs', () => {
  it('reads duration from a PCM WAV header and ignores a truncated buffer', () => {
    const bytes = new Uint8Array(44)
    const view = new DataView(bytes.buffer)
    bytes.set([82, 73, 70, 70], 0)
    bytes.set([87, 65, 86, 69], 8)
    bytes.set([102, 109, 116, 32], 12)
    view.setUint32(16, 16, true)
    view.setUint32(28, 8000, true)
    bytes.set([100, 97, 116, 97], 36)
    view.setUint32(40, 16_000, true)
    expect(wavDurationMs(bytes)).toBe(2000)
    expect(wavDurationMs(new Uint8Array([1, 2, 3]))).toBeNull()
  })
})
