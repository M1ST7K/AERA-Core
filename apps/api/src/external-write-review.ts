import {
  newExternalWriteProposal,
  type DrizzleExternalWriteApprovalStore,
  type PreparedExternalWrite,
} from '@aera/db'
import {
  exactExternalWriteHash,
  type TrustedExternalWrite,
  type TrustedExternalWriteAdapter,
} from './external-write-executor'

export type ExternalWriteSelector = Pick<TrustedExternalWrite,
  'workspaceId' | 'actorId' | 'connectionId' | 'providerKey' |
  'operation' | 'targetId'
>
type PreviewValue = string | number | boolean | null
export type ExternalWriteChange = {
  field: string
  before: PreviewValue
  after: PreviewValue
}
export type TrustedExternalWritePreview = {
  /** Resolved from current provider data by an ALLOWLISTED Core adapter. */
  write: TrustedExternalWrite
  changes: ExternalWriteChange[]
  /** A non-secret explanation of downstream implications, reviewed by provider adapter. */
  consequence: string
  irreversible: boolean
}
export type ExternalWriteReview = {
  proposalId: string
  workspaceId: string
  connectionId: string
  actorId: string
  providerKey: string
  operation: 'create' | 'update'
  targetId: string
  exactPayloadHash: string
  expectedVersion: string | null
  presentedAt: string
  expiresAt: string
  changes: ExternalWriteChange[]
  consequence: string
  /** This response is only a preview, never an executed provider change. */
  executed: false
}

const hasFreshWriteAuthority = (
  a: Awaited<ReturnType<TrustedExternalWriteAdapter['verifyFresh']>>,
) => a.canWriteWorkspace && a.providerHasWritePermission &&
  a.providerVersionMatches && a.sessionActive && a.workspaceActive

function validChanges(preview: TrustedExternalWritePreview): boolean {
  if (preview.irreversible || typeof preview.consequence !== 'string' ||
      preview.consequence.length < 1 || preview.consequence.length > 400 ||
      preview.changes.length < 1 || preview.changes.length > 30) return false
  const fields = new Set<string>()
  for (const change of preview.changes) {
    if (!change.field || change.field.length > 96 ||
        !/^[a-zA-Z0-9_:.\/-]+$/.test(change.field) ||
        fields.has(change.field) ||
        Object.is(change.before, change.after)) return false
    fields.add(change.field)
    for (const value of [change.before, change.after]) {
      if (value !== null &&
          !(typeof value === 'boolean' ||
            (typeof value === 'number' && Number.isFinite(value)) ||
            (typeof value === 'string' && value.length <= 256))) return false
    }
  }
  return true
}

export type ExternalWritePreviewAdapter = Pick<TrustedExternalWriteAdapter, 'verifyFresh'> & {
  /**
   * Read-only fetch of fresh provider record + strict operation allowlist.
   * This is the ONLY source of the complete wire request and field-level diff.
   * Never return a model-generated or browser-supplied TrustedExternalWrite.
   */
  resolve: (selector: Readonly<ExternalWriteSelector>) =>
    Promise<TrustedExternalWritePreview>
}

function sameSelector(selector: ExternalWriteSelector, write: TrustedExternalWrite): boolean {
  return selector.workspaceId === write.workspaceId &&
    selector.actorId === write.actorId &&
    selector.connectionId === write.connectionId &&
    selector.providerKey === write.providerKey &&
    selector.operation === write.operation &&
    selector.targetId === write.targetId
}

/**
 * INTERNAL ONLY: record a read-only, server-verified immutable preview.
 * No HTTP/MCP route may call this directly from user/model content.
 * A separate first-party UX must present the exact digest before confirmation.
 */
export async function prepareReviewedExternalWrite(input: {
  store: Pick<DrizzleExternalWriteApprovalStore, 'prepare'>
  selector: ExternalWriteSelector
  adapter: ExternalWritePreviewAdapter
  now: () => Date
}): Promise<ExternalWriteReview | null> {
  const { selector, adapter } = input
  // R07 ships only reversible, individually reviewed CRM task/assignee changes.
  // No deletes, sends, transitions or bulk actions through this boundary.
  if (!['create', 'update'].includes(selector.operation) ||
      !selector.workspaceId || !selector.actorId || !selector.connectionId ||
      !selector.providerKey || !selector.targetId) return null

  let write: TrustedExternalWrite
  let changes: ExternalWriteChange[]
  let consequence: string
  let exactPayloadHash: string
  try {
    const preview = await adapter.resolve(Object.freeze({ ...selector }))
    if (!sameSelector(selector, preview.write) ||
        !validChanges(preview)) return null
    // Own the immutable request and visible diff BEFORE any awaited permission
    // checks. Neither the adapter nor concurrent tasks may swap bytes after hash.
    write = structuredClone(preview.write) as TrustedExternalWrite
    changes = preview.changes.map((change) => Object.freeze({ ...change }))
    consequence = preview.consequence
    exactPayloadHash = exactExternalWriteHash(write)
    const freeze = (value: unknown): void => {
      if (!value || typeof value !== 'object') return
      Object.freeze(value)
      for (const child of Object.values(value)) freeze(child)
    }
    freeze(write)
    if (!hasFreshWriteAuthority(await adapter.verifyFresh(write)))
      return null
  } catch { return null }

  const presentedAt = input.now().toISOString()
  const expiresAt = new Date(Date.parse(presentedAt) + 5 * 60_000).toISOString()
  let proposal: PreparedExternalWrite
  try {
    const { request: _request, ...action } = write
    void _request
    proposal = newExternalWriteProposal({
      ...action, exactPayloadHash, presentedAt, expiresAt,
    })
    await input.store.prepare(proposal)
  } catch { return null }

  return {
    proposalId: proposal.id,
    workspaceId: proposal.workspaceId,
    connectionId: proposal.connectionId,
    actorId: proposal.actorId,
    providerKey: proposal.providerKey,
    operation: proposal.operation as 'create' | 'update',
    targetId: proposal.targetId,
    exactPayloadHash,
    expectedVersion: proposal.expectedVersion,
    presentedAt,
    expiresAt,
    changes,
    consequence,
    executed: false,
  }
}

/**
 * INTERNAL server-side confirmation command. Caller MUST be a different,
 * authenticated first-party interaction that actually presented the proposal
 * ID/digest in its UI. Never call from chatbot text or immediately after prepare.
 */
export async function confirmReviewedExternalWrite(input: {
  store: Pick<DrizzleExternalWriteApprovalStore, 'confirm'>
  workspaceId: string
  actorId: string
  proposalId: string
  exactPayloadHash: string
  authority: {
    sessionActive: boolean
    workspaceActive: boolean
    canWriteWorkspace: boolean
  }
  now: () => Date
}): Promise<boolean> {
  if (!input.actorId || !input.workspaceId || !input.proposalId ||
      !/^[a-f0-9]{64}$/.test(input.exactPayloadHash) ||
      !input.authority.sessionActive || !input.authority.workspaceActive ||
      !input.authority.canWriteWorkspace) return false
  return input.store.confirm({
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    proposalId: input.proposalId,
    exactPayloadHash: input.exactPayloadHash,
    confirmedAt: input.now().toISOString(),
    ...input.authority,
  })
}
