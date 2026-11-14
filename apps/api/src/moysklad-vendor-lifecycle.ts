import { isExpectedMoyskladAppId, type MoyskladVendorConfig } from './moysklad-vendor-auth'

/**
 * Pure, post-JWT Vendor API lifecycle contract. Caller MUST first run
 * verifyMoyskladVendorJwt with a durable replay store and only then call this parser.
 * Parsing a signed install is not consent to bind the account to an AERA workspace.
 *
 * Contract: https://dev.moysklad.ru/doc/api/vendor/1.0/
 * Verified cause spellings against the official moysklad/node-js-demo-app.
 */
export type MoyskladVendorCause =
  'Install' | 'Resume' | 'TariffChanged' | 'Autoprolongation' | 'Suspend' | 'Uninstall'

export type MoyskladLifecycleEvent = Readonly<{
  appId: string
  accountId: string
  cause: MoyskladVendorCause
  action: 'install' | 'resume' | 'metadata' | 'suspend' | 'uninstall'
  /** Sensitive customer JSON API token: only the encrypted installation store may persist it. */
  accessTokens?: readonly string[]
}>

export type MoyskladInstallationPhase =
  'PENDING_OWNER_CLAIM' | 'CLAIMING' | 'ACTIVE' | 'SUSPENDED' | 'UNINSTALLED'

export type MoyskladInstallation = Readonly<{
  appId: string
  accountId: string
  phase: MoyskladInstallationPhase
  /** AERA user binding is absent until separately authenticated owner claim. */
  workspaceId: string | null
}>

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const TOKEN = /^[\x21-\x7e]{1,4096}$/
// Both are first-party JSON API 1.2 resources; published Vendor descriptors
// may use online.moysklad.ru while the JSON API client uses api.moysklad.ru.
// Never accept a redirect, arbitrary host, query or a different API version.
const REMAP_RESOURCES = new Set([
  'https://api.moysklad.ru/api/remap/1.2',
  'https://online.moysklad.ru/api/remap/1.2',
])

function invalid(): never {
  // Never print a vendor callback or any access token.
  throw new Error('MOYSKLAD_VENDOR_LIFECYCLE_INVALID')
}
function object(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null
}

/**
 * The app's descriptor grants custom read-only permissions. An install carrying
 * admin scope or write rights must not be accepted or stored as a usable grant.
 * Unknown elevated permissions fail closed; read flags alone do not constitute
 * a workspace claim or permission to start syncing.
 */
function isReadOnlyPermissions(value: unknown, depth = 0): boolean {
  const permissions = object(value)
  if (!permissions || depth > 5) return false
  const entries = Object.entries(permissions)
  if (entries.length === 0 || entries.length > 256) return false
  for (const [key, raw] of entries) {
    // Never accept a future/unknown privilege simply because its value is "ALL".
    // Preserve safe deny-only flags; reject prototype properties at any nesting.
    if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(key) || key === 'constructor' || key === 'prototype')
      return false
    if (
      /^(?:create|update|delete|remove|edit|admin|approve|write|modify|post|put|patch)$/i.test(key)
    ) {
      if (raw !== false && raw !== null && raw !== 'NONE' && raw !== 'NO') return false
      continue
    }
    if (typeof raw === 'boolean') {
      if (raw && !/^(?:view|read|list)(?:[A-Z][A-Za-z0-9]*)?$/.test(key)) return false
    } else if (typeof raw === 'string') {
      // The provider documents ALL/OWN/NONE on view permission leaves only.
      if (
        !/^(?:view|read|list)(?:[A-Z][A-Za-z0-9]*)?$/.test(key) ||
        !['ALL', 'OWN', 'NONE', 'NO'].includes(raw.toUpperCase())
      )
        return false
    } else if (!isReadOnlyPermissions(raw, depth + 1)) {
      return false
    }
  }
  return true
}

/** Consume only after HS256/JTI verification, under the validated appId/accountId route. */
export function parseMoyskladVendorLifecycle(
  method: string,
  appId: string,
  accountId: string,
  body: unknown,
  config: MoyskladVendorConfig,
): MoyskladLifecycleEvent {
  if (!isExpectedMoyskladAppId(appId, config) || !UUID.test(accountId)) return invalid()
  const payload = object(body)
  const cause = payload?.['cause']
  const appUid = payload?.['appUid']
  // Vendor API allows omitting appUid. The signed route appId and HS256/JTI
  // validation are authoritative; a supplied appUid must match exactly.
  if (appUid !== undefined && appUid !== config.appUid) return invalid()
  if (method === 'PUT') {
    if (
      cause !== 'Install' &&
      cause !== 'Resume' &&
      cause !== 'TariffChanged' &&
      cause !== 'Autoprolongation'
    )
      return invalid()
    const action = cause === 'Install' ? 'install' : cause === 'Resume' ? 'resume' : 'metadata'
    const access = payload?.['access']
    if (
      (cause === 'Install' || cause === 'Resume') &&
      (!Array.isArray(access) || access.length === 0)
    )
      return invalid()
    let accessTokens: string[] | undefined
    if (access !== undefined) {
      if (action === 'metadata') return invalid()
      if (!Array.isArray(access) || access.length !== 1) return invalid()
      accessTokens = access.map((item) => {
        const grant = object(item)
        const token = grant?.['access_token']
        const scope = grant?.['scope']
        if (
          typeof grant?.['resource'] !== 'string' ||
          !REMAP_RESOURCES.has(grant['resource']) ||
          !Array.isArray(scope) ||
          scope.length !== 1 ||
          scope[0] !== 'custom' ||
          !isReadOnlyPermissions(grant?.['permissions']) ||
          typeof token !== 'string' ||
          !TOKEN.test(token)
        )
          return invalid()
        return token
      })
    }
    return {
      appId: appId.toLowerCase(),
      accountId: accountId.toLowerCase(),
      cause,
      action,
      ...(accessTokens ? { accessTokens } : {}),
    }
  }
  if (method === 'DELETE') {
    if (cause !== 'Uninstall' && cause !== 'Suspend') return invalid()
    const access = payload?.['access']
    if (access !== undefined) return invalid()
    return {
      appId: appId.toLowerCase(),
      accountId: accountId.toLowerCase(),
      cause,
      action: cause === 'Uninstall' ? 'uninstall' : 'suspend',
    }
  }
  return invalid()
}

/**
 * Deterministic state transition, not persistence. New installs are unclaimed and
 * MUST NOT sync or expose a client token even when a JWT is genuinely from MoySklad.
 * Owner claim, encryption, revocation and worker stop are separate atomic DB operations.
 */
export function nextMoyskladInstallation(
  previous: MoyskladInstallation | null,
  event: MoyskladLifecycleEvent,
): MoyskladInstallation {
  if (previous && (previous.appId !== event.appId || previous.accountId !== event.accountId))
    return invalid()
  switch (event.action) {
    case 'install':
      // Reinstall is always a fresh owner claim, never resurrect a revoked workspace grant.
      return {
        appId: event.appId,
        accountId: event.accountId,
        phase: 'PENDING_OWNER_CLAIM',
        workspaceId: null,
      }
    case 'resume':
      // A resumed installation can rotate its Vendor access token. The
      // tenant's previously encrypted REST-source token is NOT atomically
      // rotated by this lifecycle transaction. Never keep a source ACTIVE
      // using a stale credential; revoke it and require fresh owner proof.
      // This applies even if the pre-event phase was ACTIVE.
      return {
        appId: event.appId,
        accountId: event.accountId,
        phase: 'PENDING_OWNER_CLAIM',
        workspaceId: null,
      }
    case 'metadata':
      if (!previous || previous.phase === 'UNINSTALLED') return invalid()
      return previous
    case 'suspend':
      if (!previous || previous.phase === 'UNINSTALLED') return invalid()
      return { ...previous, phase: 'SUSPENDED' }
    case 'uninstall':
      // Retain only non-secret audit identity; credentials must be revoked/deleted atomically.
      return {
        appId: event.appId,
        accountId: event.accountId,
        phase: 'UNINSTALLED',
        workspaceId: null,
      }
  }
}

/** The only provider-visible status suitable before owner consent is SettingsRequired. */
export function moyskladInstallationVendorStatus(
  state: MoyskladInstallation,
): 'SettingsRequired' | 'Activated' | 'Suspended' | 'Uninstalled' {
  switch (state.phase) {
    case 'ACTIVE':
      return 'Activated'
    case 'PENDING_OWNER_CLAIM':
    case 'CLAIMING':
      return 'SettingsRequired'
    case 'SUSPENDED':
      return 'Suspended'
    case 'UNINSTALLED':
      return 'Uninstalled'
  }
}
