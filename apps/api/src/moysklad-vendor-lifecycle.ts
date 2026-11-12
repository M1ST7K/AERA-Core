import {
  isExpectedMoyskladAppId,
  type MoyskladVendorConfig,
} from './moysklad-vendor-auth'

/**
 * Pure, post-JWT Vendor API lifecycle contract. Caller MUST first run
 * verifyMoyskladVendorJwt with a durable replay store and only then call this parser.
 * Parsing a signed install is not consent to bind the account to an AERA workspace.
 *
 * Contract: https://dev.moysklad.ru/doc/api/vendor/1.0/
 * Verified cause spellings against the official moysklad/node-js-demo-app.
 */
export type MoyskladVendorCause =
  | 'Install' | 'Resume' | 'TariffChanged' | 'Autoprolongation' | 'Suspend' | 'Uninstall'

export type MoyskladLifecycleEvent = Readonly<{
  appId: string
  accountId: string
  cause: MoyskladVendorCause
  action: 'install' | 'resume' | 'metadata' | 'suspend' | 'uninstall'
  /** Sensitive customer JSON API token: only the encrypted installation store may persist it. */
  accessToken?: string
}>

export type MoyskladInstallationPhase = 'PENDING_OWNER_CLAIM' | 'ACTIVE' | 'SUSPENDED' | 'UNINSTALLED'

export type MoyskladInstallation = Readonly<{
  appId: string
  accountId: string
  phase: MoyskladInstallationPhase
  /** AERA user binding is absent until separately authenticated owner claim. */
  workspaceId: string | null
}>

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const TOKEN = /^[\x21-\x7e]{1,4096}$/

function invalid(): never {
  // Never print a vendor callback or any access token.
  throw new Error('MOYSKLAD_VENDOR_LIFECYCLE_INVALID')
}
function object(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>> : null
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
  if (typeof appUid !== 'string' || appUid !== config.appUid) return invalid()
  if (method === 'PUT') {
    if (cause !== 'Install' && cause !== 'Resume' &&
        cause !== 'TariffChanged' && cause !== 'Autoprolongation')
      return invalid()
    const action = cause === 'Install' ? 'install' :
      cause === 'Resume' ? 'resume' : 'metadata'
    const access = payload?.['access']
    if ((cause === 'Install' || cause === 'Resume') &&
        (!Array.isArray(access) || access.length !== 1))
      return invalid()
    let accessToken: string | undefined
    if (Array.isArray(access)) {
      if (access.length !== 1 || !object(access[0])) return invalid()
      const token = object(access[0])?.['access_token']
      if (typeof token !== 'string' || !TOKEN.test(token)) return invalid()
      accessToken = token
    }
    return {
      appId: appId.toLowerCase(), accountId: accountId.toLowerCase(),
      cause, action,
      ...(accessToken ? { accessToken } : {}),
    }
  }
  if (method === 'DELETE') {
    if (cause !== 'Uninstall' && cause !== 'Suspend') return invalid()
    const access = payload?.['access']
    if (access !== undefined) return invalid()
    return {
      appId: appId.toLowerCase(), accountId: accountId.toLowerCase(), cause,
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
      return { appId: event.appId, accountId: event.accountId, phase: 'PENDING_OWNER_CLAIM', workspaceId: null }
    case 'resume':
      if (!previous || previous.phase === 'UNINSTALLED')
        return { appId: event.appId, accountId: event.accountId, phase: 'PENDING_OWNER_CLAIM', workspaceId: null }
      return previous.phase === 'ACTIVE'
        ? previous
        : { ...previous, phase: 'PENDING_OWNER_CLAIM', workspaceId: null }
    case 'metadata':
      if (!previous || previous.phase === 'UNINSTALLED') return invalid()
      return previous
    case 'suspend':
      if (!previous || previous.phase === 'UNINSTALLED') return invalid()
      return { ...previous, phase: 'SUSPENDED' }
    case 'uninstall':
      // Retain only non-secret audit identity; credentials must be revoked/deleted atomically.
      return { appId: event.appId, accountId: event.accountId, phase: 'UNINSTALLED', workspaceId: null }
  }
}

/** The only provider-visible status suitable before owner consent is SettingsRequired. */
export function moyskladInstallationVendorStatus(state: MoyskladInstallation):
  'SettingsRequired' | 'Activated' | 'Suspended' | 'Uninstalled' {
  switch (state.phase) {
    case 'ACTIVE': return 'Activated'
    case 'PENDING_OWNER_CLAIM': return 'SettingsRequired'
    case 'SUSPENDED': return 'Suspended'
    case 'UNINSTALLED': return 'Uninstalled'
  }
}
