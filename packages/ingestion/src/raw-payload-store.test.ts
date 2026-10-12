import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  MemoryRawPayloadStore,
  RawPayloadConflictError,
  RawPayloadIntegrityError,
  type RawPayloadScope,
} from './raw-payload-store'

const receivedAt = '2026-10-13T00:30:00.000Z'
const bytes = (value: string) => new TextEncoder().encode(value)
const sha256 = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')

const scope = (overrides: Partial<RawPayloadScope> = {}): RawPayloadScope => ({
  workspaceId: 'ws_raw_payload',
  connectionId: 'conn_raw_payload',
  payloadReference: 'raw/ws_raw_payload/conn_raw_payload/example',
  ...overrides,
})

describe('MemoryRawPayloadStore contract', () => {
  it('round-trips payload bytes and metadata through an explicit tenant scope', async () => {
    const store = new MemoryRawPayloadStore()
    const payload = bytes('{"event":"created"}')
    const target = scope()

    await expect(
      store.put({
        ...target,
        payloadHash: sha256(payload),
        bytes: payload,
        contentType: 'application/json',
        receivedAt,
      }),
    ).resolves.toEqual({ status: 'stored', byteLength: payload.byteLength })

    await expect(store.get(target)).resolves.toMatchObject({
      ...target,
      payloadHash: sha256(payload),
      byteLength: payload.byteLength,
      contentType: 'application/json',
      receivedAt,
    })
    expect(Array.from((await store.get(target))!.bytes)).toEqual(Array.from(payload))
  })

  it('is idempotent for the same scoped reference and identical bytes', async () => {
    const store = new MemoryRawPayloadStore()
    const payload = bytes('same-provider-event')
    const input = {
      ...scope(),
      payloadHash: sha256(payload),
      bytes: payload,
      contentType: null,
      receivedAt,
    }

    await expect(store.put(input)).resolves.toEqual({
      status: 'stored',
      byteLength: payload.byteLength,
    })
    await expect(store.put(input)).resolves.toEqual({
      status: 'already_stored',
      byteLength: payload.byteLength,
    })
  })

  it('rejects a caller hash that does not match the payload bytes', async () => {
    const store = new MemoryRawPayloadStore()

    await expect(
      store.put({
        ...scope(),
        payloadHash: '0'.repeat(64),
        bytes: bytes('tampered'),
        contentType: null,
        receivedAt,
      }),
    ).rejects.toBeInstanceOf(RawPayloadIntegrityError)
    await expect(store.get(scope())).resolves.toBeUndefined()
  })

  it('never overwrites a scoped reference with different payload bytes', async () => {
    const store = new MemoryRawPayloadStore()
    const original = bytes('original')
    const conflicting = bytes('conflicting')
    const target = scope()

    await store.put({
      ...target,
      payloadHash: sha256(original),
      bytes: original,
      contentType: null,
      receivedAt,
    })

    await expect(
      store.put({
        ...target,
        payloadHash: sha256(conflicting),
        bytes: conflicting,
        contentType: null,
        receivedAt,
      }),
    ).rejects.toBeInstanceOf(RawPayloadConflictError)
    expect(new TextDecoder().decode((await store.get(target))!.bytes)).toBe('original')
  })

  it('does not allow a reference-only lookup to cross workspace or connection scope', async () => {
    const store = new MemoryRawPayloadStore()
    const payload = bytes('tenant-private')
    const target = scope()

    await store.put({
      ...target,
      payloadHash: sha256(payload),
      bytes: payload,
      contentType: null,
      receivedAt,
    })

    await expect(store.get({ ...target, workspaceId: 'ws_foreign' })).resolves.toBeUndefined()
    await expect(store.get({ ...target, connectionId: 'conn_foreign' })).resolves.toBeUndefined()
    await expect(store.get(target)).resolves.toBeDefined()
  })

  it('returns defensive byte copies and supports explicit idempotent deletion', async () => {
    const store = new MemoryRawPayloadStore()
    const payload = bytes('immutable-copy')
    const target = scope()

    await store.put({
      ...target,
      payloadHash: sha256(payload),
      bytes: payload,
      contentType: null,
      receivedAt,
    })

    const first = (await store.get(target))!
    first.bytes[0] = 0
    expect(new TextDecoder().decode((await store.get(target))!.bytes)).toBe('immutable-copy')

    await expect(store.delete(target)).resolves.toBe(true)
    await expect(store.delete(target)).resolves.toBe(false)
    await expect(store.get(target)).resolves.toBeUndefined()
  })
})
