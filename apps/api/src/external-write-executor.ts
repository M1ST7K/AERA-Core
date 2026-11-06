import { createHash } from 'node:crypto'
import type {
  DrizzleExternalWriteApprovalStore,
  PreparedExternalWrite,
} from '@aera/db'

/**
 * A server-owned, provider-verified request corresponding to a field-level preview.
 * Never assemble this object from an LLM reply or a browser-provided approval flag.
 * The provider adapter owns the allowlisted host, route, fields and preconditions.
 */
export type TrustedExternalWrite = Pick<PreparedExternalWrite,
  'workspaceId' | 'actorId' | 'connectionId' | 'providerKey' |
  'operation' | 'targetId' | 'expectedVersion'
> & {
  request: {
    method: 'POST' | 'PATCH' | 'PUT' | 'DELETE'
    /** Relative provider path only; adapter must independently enforce its allowlist. */
    path: string
    query?: Record<string, string>
    body?: unknown
  }
}

type FreshWriteAuthority = {
  canWriteWorkspace: boolean
  providerHasWritePermission: boolean
  providerVersionMatches: boolean
  sessionActive: boolean
  workspaceActive: boolean
}

/**
 * These functions are TRUSTED server-only adapters. A successful preview alone
 * never permits a mutation: verifyFresh must redo role, provider scope, source,
 * workspace freeze, session and record precondition checks immediately before claim.
 * send MUST honor provider idempotency/If-Match if supported, and never auto-retry
 * an unknown result. The adapter must never leak credentials in its response.
 */
export type TrustedExternalWriteAdapter = {
  verifyFresh: (write: Readonly<TrustedExternalWrite>) => Promise<FreshWriteAuthority>
  send: (request: {
    write: Readonly<TrustedExternalWrite>
    proposalId: string
    idempotencyKey: string
    expectedVersion: string | null
  }) => Promise<'succeeded' | 'failed' | 'unknown'>
}

const methodForOperation: Record<TrustedExternalWrite['operation'], string[]> = {
  create: ['POST'],
  // RPC-style CRM APIs (Bitrix24 `crm.deal.update`) update with POST; the method is hashed.
  update: ['PATCH', 'PUT', 'POST'],
  delete: ['DELETE'],
  send: ['POST'],
  transition: ['PATCH', 'POST'],
}

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 12) throw new Error('External write payload nesting exceeds limit')
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) {
    if (value.length > 1_000 || Object.keys(value).length !== value.length)
      throw new Error('External write array is sparse, extended or oversized')
    return '[' + value.map((v) => canonicalJson(v, depth + 1)).join(',') + ']'
  }
  if (typeof value === 'object' && value !== null &&
      (Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null)) {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    if (keys.length > 100) throw new Error('External write object exceeds limit')
    if (keys.some((k) => ['__proto__', 'prototype', 'constructor'].includes(k)))
      throw new Error('Unsafe external write payload key')
    return '{' + keys.map((key) =>
      JSON.stringify(key) + ':' + canonicalJson(record[key], depth + 1)).join(',') + '}'
  }
  throw new Error('External write payload must be finite plain JSON')
}

/** SHA-256 binds every request field, destination, actor and optimistic version. */
export function exactExternalWriteHash(write: TrustedExternalWrite): string {
  if (!write.workspaceId || !write.actorId || !write.connectionId ||
      !write.providerKey || !write.targetId ||
      write.targetId.length > 256 ||
      !methodForOperation[write.operation]?.includes(write.request.method) ||
      !/^\/[A-Za-z0-9/_~.-]{1,255}$/.test(write.request.path) ||
      write.request.path.includes('..') || write.request.path.includes('//') ||
      ((write.operation === 'update' || write.operation === 'delete' ||
        write.operation === 'transition') && !write.expectedVersion))
    throw new Error('Untrusted external write request')
  const json = canonicalJson({
    workspaceId: write.workspaceId,
    actorId: write.actorId,
    connectionId: write.connectionId,
    providerKey: write.providerKey,
    operation: write.operation,
    targetId: write.targetId,
    expectedVersion: write.expectedVersion,
    request: {
      method: write.request.method,
      path: write.request.path,
      query: write.request.query ?? null,
      body: write.request.body ?? null,
    },
  })
  if (Buffer.byteLength(json, 'utf8') > 32 * 1024)
    throw new Error('External write request exceeds limit')
  return createHash('sha256').update(json).digest('hex')
}

function sealTrustedWrite(write: TrustedExternalWrite): TrustedExternalWrite {
  // Deep-copy into the closed request schema and freeze it. Trusted authorization
  // hooks cannot change a separately confirmed provider wire after its hash check.
  const sealed: TrustedExternalWrite = {
    workspaceId: write.workspaceId, actorId: write.actorId,
    connectionId: write.connectionId, providerKey: write.providerKey,
    operation: write.operation, targetId: write.targetId,
    expectedVersion: write.expectedVersion,
    request: {
      method: write.request.method, path: write.request.path,
      ...(write.request.query === undefined ? {} : {
        query: JSON.parse(canonicalJson(write.request.query)) as Record<string, string>,
      }),
      ...(write.request.body === undefined ? {} : {
        body: JSON.parse(canonicalJson(write.request.body)) as unknown,
      }),
    },
  }
  const freeze = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  freeze(sealed)
  return sealed
}

export type ExternalWriteOutcome =
  { status: 'blocked' | 'succeeded' | 'failed' | 'unknown' }

/**
 * The ONLY permitted outbound mutation order: approved ledger lookup -> canonical
 * digest comparison -> trusted fresh authority -> one-time DB CAS -> provider call
 * -> terminal/unknown outcome. Not registered as an HTTP or MCP route. A separate
 * first-party prepare/present and later confirm flow is mandatory.
 *
 * A crash after CAS is intentionally not retried: the durable "claimed" state
 * requires explicit provider reconciliation before any new proposal is created.
 */
export async function executeApprovedExternalWriteOnce(input: {
  store: Pick<DrizzleExternalWriteApprovalStore, 'get' | 'claim' | 'settle'>
  proposalId: string
  write: TrustedExternalWrite
  adapter: TrustedExternalWriteAdapter
  now: () => Date
}): Promise<ExternalWriteOutcome> {
  const { store, proposalId, adapter } = input
  let write: TrustedExternalWrite
  let digest: string
  try {
    write = sealTrustedWrite(input.write)
    digest = exactExternalWriteHash(write)
  } catch { return { status: 'blocked' } }
  const proposal = await store.get(write.workspaceId, proposalId, write.actorId)
  if (!proposal || proposal.status !== 'approved' ||
      proposal.connectionId !== write.connectionId ||
      proposal.providerKey !== write.providerKey ||
      proposal.operation !== write.operation ||
      proposal.targetId !== write.targetId ||
      proposal.expectedVersion !== write.expectedVersion ||
      proposal.exactPayloadHash !== digest ||
      !proposal.confirmedAt) return { status: 'blocked' }

  const previewCheckAt = input.now().toISOString()
  if (!(Date.parse(proposal.presentedAt) < Date.parse(proposal.confirmedAt) &&
      Date.parse(proposal.confirmedAt) < Date.parse(previewCheckAt) &&
      Date.parse(previewCheckAt) < Date.parse(proposal.expiresAt)))
    return { status: 'blocked' }

  let authority: FreshWriteAuthority
  try { authority = await adapter.verifyFresh(write) }
  catch { return { status: 'blocked' } }
  if (!authority.sessionActive || !authority.workspaceActive ||
      !authority.canWriteWorkspace || !authority.providerHasWritePermission ||
      !authority.providerVersionMatches) return { status: 'blocked' }

  // Fresh authority may involve slow provider reads. Re-evaluate wall-clock
  // expiry IMMEDIATELY before CAS, not at the beginning of those reads.
  const claimAt = input.now().toISOString()
  if (!(Date.parse(proposal.confirmedAt) < Date.parse(claimAt) &&
      Date.parse(claimAt) < Date.parse(proposal.expiresAt)))
    return { status: 'blocked' }

  // CAS is the only boundary after which any external request can be sent.
  const claimed = await store.claim({
    proposalId, workspaceId: write.workspaceId, actorId: write.actorId,
    connectionId: write.connectionId, providerKey: write.providerKey,
    operation: write.operation, targetId: write.targetId,
    exactPayloadHash: digest, expectedVersion: write.expectedVersion,
    now: claimAt, ...authority,
  })
  if (!claimed) return { status: 'blocked' }

  let outcome: 'succeeded' | 'failed' | 'unknown' = 'unknown'
  try {
    const result = await adapter.send({
      write, proposalId, idempotencyKey: proposalId,
      expectedVersion: write.expectedVersion,
    })
    if (result === 'succeeded' || result === 'failed') outcome = result
  } catch {
    // Even a timeout may have applied the write. Never resubmit automatically.
  }
  try {
    const saved = await store.settle({
      workspaceId: write.workspaceId, proposalId, status: outcome,
      at: input.now().toISOString(),
    })
    if (!saved) return { status: 'unknown' }
  } catch {
    // The claimed ledger row still prevents any automatic replay.
    return { status: 'unknown' }
  }
  return { status: outcome }
}
