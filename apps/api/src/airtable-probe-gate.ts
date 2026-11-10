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
): RestTransport {
  return (request) => {
    const url = request.url
    const match =
      url.protocol === 'https:' &&
      url.hostname === 'api.airtable.com' &&
      url.port === '' &&
      url.pathname.match(/^\/v0\/(app[A-Za-z0-9]{14})\/(tbl[A-Za-z0-9]{14})(?:\/.*)?$/)
    const baseId = match && match[1]
    return baseId
      ? repo.withAirtableRequestGate(baseId, () => delegate(request))
      : delegate(request)
  }
}
