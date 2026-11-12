import type { MoyskladInstallation } from './moysklad-vendor-lifecycle'

/**
 * A signed Vendor API install is NOT an AERA workspace-ownership proof.
 * The owner must authenticate in AERA and separately show provider access via
 * a tenant-owned JSON API credential, then AERA must perform the fixed GET
 * https://api.moysklad.ru/api/remap/1.2/context/employee and parse accountId.
 *
 * The route responsible for this gate must verify the currently active AERA
 * workspace owner, connection ownership and encrypted stored credentials.
 * This pure boundary never reads a browser-supplied accountId as an authority.
 *
 * Official source: https://dev.moysklad.ru/doc/api/remap/1.2/
 */
export const MOYSKLAD_ACCOUNT_PROOF_URL =
  'https://api.moysklad.ru/api/remap/1.2/context/employee'

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const WORKSPACE = /^ws_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const CONNECTION = /^conn_[a-z0-9-]{8,100}$/i

function invalid(): never {
  throw new Error('MOYSKLAD_VENDOR_OWNER_CLAIM_UNVERIFIED')
}
function record(value: unknown): Readonly<Record<string, unknown>> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : null
}

/**
 * Must be called only with the response from the trusted fixed-origin provider
 * GET made using the encrypted credentials of a source already owned by AERA.
 * An employee's own id is NOT the accountId.
 */
export function moyskladAccountFromEmployeeResponse(body: unknown): string {
  const employee = record(body)
  const accountId = employee?.['accountId']
  if (typeof accountId !== 'string' || !UUID.test(accountId))
    return invalid()
  return accountId.toLowerCase()
}

export type MoyskladOwnerProof = Readonly<{
  workspaceId: string
  connectionId: string
  /** Actual AERA membership role loaded on the server, never a browser body field. */
  actorRole: 'owner' | 'admin' | 'member' | 'viewer'
  /** Account from GET /context/employee with this workspace's saved credential. */
  providerAccountId: string
  /** Verified provider account may be claimed only by the matching workspace owner. */
  sourceWorkspaceId: string
  sourceProvider: 'moysklad'
  sourceConnected: boolean
}>

/**
 * A validated pre-activation state. Persistence of ACTIVE requires an atomic
 * globally unique vendor account claim, revocation-safe storage and a first read.
 * It is NOT itself a DB write or a grant to background data processing.
 */
export function validateMoyskladOwnerClaim(
  installation: MoyskladInstallation,
  proof: MoyskladOwnerProof,
): Readonly<{ accountId: string; workspaceId: string; connectionId: string }> {
  if (
    installation.phase !== 'PENDING_OWNER_CLAIM' ||
    installation.workspaceId !== null ||
    !UUID.test(installation.appId) ||
    !UUID.test(installation.accountId) ||
    !WORKSPACE.test(proof.workspaceId) ||
    proof.sourceWorkspaceId !== proof.workspaceId ||
    proof.actorRole !== 'owner' ||
    proof.sourceProvider !== 'moysklad' ||
    proof.sourceConnected !== true ||
    !CONNECTION.test(proof.connectionId) ||
    !UUID.test(proof.providerAccountId) ||
    proof.providerAccountId.toLowerCase() !== installation.accountId.toLowerCase()
  ) return invalid()
  return {
    accountId: installation.accountId.toLowerCase(),
    workspaceId: proof.workspaceId,
    connectionId: proof.connectionId,
  }
}
