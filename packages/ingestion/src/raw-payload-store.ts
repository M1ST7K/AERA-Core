import { createHash } from 'node:crypto'

export type RawPayloadScope = {
  workspaceId: string
  connectionId: string
  payloadReference: string
}

export type RawPayloadWrite = RawPayloadScope & {
  payloadHash: string
  bytes: Uint8Array
  contentType: string | null
  receivedAt: string
}

export type StoredRawPayload = RawPayloadScope & {
  payloadHash: string
  bytes: Uint8Array
  byteLength: number
  contentType: string | null
  receivedAt: string
}

export type RawPayloadPutResult = {
  status: 'stored' | 'already_stored'
  byteLength: number
}

/**
 * Durable implementations back RawIngestionEnvelope.payloadReference.
 *
 * Every operation is explicitly workspace + connection scoped. Callers never get a global
 * reference-only lookup because payloadReference is metadata, not an authorization boundary.
 * Retention is intentionally caller/provider policy; the store does not invent a TTL.
 */
export interface RawPayloadStore {
  put(payload: RawPayloadWrite): Promise<RawPayloadPutResult>
  get(scope: RawPayloadScope): Promise<StoredRawPayload | undefined>
  delete(scope: RawPayloadScope): Promise<boolean>
}

export class RawPayloadIntegrityError extends Error {
  readonly code = 'RAW_PAYLOAD_INTEGRITY_ERROR'

  constructor(message = 'Raw payload hash does not match bytes') {
    super(message)
    this.name = 'RawPayloadIntegrityError'
  }
}

export class RawPayloadConflictError extends Error {
  readonly code = 'RAW_PAYLOAD_CONFLICT'

  constructor(message = 'Raw payload reference already contains different bytes') {
    super(message)
    this.name = 'RawPayloadConflictError'
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function scopedKey(scope: RawPayloadScope): string {
  // JSON encoding avoids delimiter/path traversal ambiguity and ensures the in-memory contract
  // mirrors a provider implementation that composes tenant scope independently of the reference.
  return JSON.stringify([scope.workspaceId, scope.connectionId, scope.payloadReference])
}

function copyBytes(bytes: Uint8Array): Uint8Array {
  return Uint8Array.from(bytes)
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

/**
 * Local/unit-test implementation only. It proves storage semantics but is not durable and must
 * never be treated as sufficient evidence for ADR-019 quarantine acknowledgement in production.
 */
export class MemoryRawPayloadStore implements RawPayloadStore {
  private readonly payloads = new Map<string, StoredRawPayload>()

  async put(payload: RawPayloadWrite): Promise<RawPayloadPutResult> {
    const calculatedHash = sha256Hex(payload.bytes)
    if (calculatedHash !== payload.payloadHash.toLowerCase()) throw new RawPayloadIntegrityError()

    const key = scopedKey(payload)
    const existing = this.payloads.get(key)
    if (existing) {
      if (existing.payloadHash !== calculatedHash || !sameBytes(existing.bytes, payload.bytes))
        throw new RawPayloadConflictError()
      return { status: 'already_stored', byteLength: existing.byteLength }
    }

    const bytes = copyBytes(payload.bytes)
    this.payloads.set(key, {
      workspaceId: payload.workspaceId,
      connectionId: payload.connectionId,
      payloadReference: payload.payloadReference,
      payloadHash: calculatedHash,
      bytes,
      byteLength: bytes.byteLength,
      contentType: payload.contentType,
      receivedAt: payload.receivedAt,
    })
    return { status: 'stored', byteLength: bytes.byteLength }
  }

  async get(scope: RawPayloadScope): Promise<StoredRawPayload | undefined> {
    const stored = this.payloads.get(scopedKey(scope))
    return stored ? { ...stored, bytes: copyBytes(stored.bytes) } : undefined
  }

  async delete(scope: RawPayloadScope): Promise<boolean> {
    return this.payloads.delete(scopedKey(scope))
  }
}
