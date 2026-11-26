import { createTBankTlsTransport as scoped } from '@aera/connector-tbank-tacq'
import type { TBankTransport } from './tbank'

// One copy of the pinned Russian Trusted Root CA, shared with the EACQ and TACQ readers.
export { RUSSIAN_TRUSTED_ROOT_CA_PEM } from '@aera/connector-tbank-tacq'

/** HTTPS transport for the AERA billing client with the Russian Trusted Root CA scoped to it. */
export function createTBankTlsTransport(): TBankTransport {
  return scoped({ timeoutMs: 15_000, maxResponseBytes: 1024 * 1024 })
}
