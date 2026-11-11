import { safeGetJson, type RestTransport } from '@aera/connector-rest'
import type { WorkspaceRepository } from '@aera/ingestion'

/**
 * The OAuth activation probe is a real Airtable table read. It must share
 * the worker's distributed per-base rate budget across API processes/tenants.
 * Keep the hardened upstream transport unchanged for SSRF/size limits.
 */
export function airtableProbeTransport(
  repo: Pick<WorkspaceRepository, 'withAirtableRequestGate'>,
  delegate: RestTransport = safeGetJson,
  onTransportFailure?: (error: unknown) => void,
): RestTransport {
  return async (request) => {
    const url = request.url
    const match =
      url.protocol === 'https:' &&
      url.hostname === 'api.airtable.com' &&
      url.port === '' &&
      url.pathname.match(/^\/v0\/(app[A-Za-z0-9]{14})\/(tbl[A-Za-z0-9]{14})(?:\/.*)?$/)
    const baseId = match && match[1]
    try {
      return await (baseId
        ? repo.withAirtableRequestGate(baseId, () => delegate(request))
        : delegate(request))
    } catch (error) {
      // The REST client turns unrecognized transport exceptions into generic
      // provider failures. Keep original evidence entirely server-side first.
      try {
        onTransportFailure?.(error)
      } catch {
        /* diagnostics must never alter the original provider failure */
      }
      throw error
    }
  }
}
