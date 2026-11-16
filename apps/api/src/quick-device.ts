import { createHash } from 'node:crypto'

const DEVICE_PROOF = /^[A-Za-z0-9_-]{43}$/

/** Non-reversible identifier of a server-issued 256-bit HttpOnly browser secret. */
export function quickDeviceHash(proof: string | undefined): string | null {
  return proof && DEVICE_PROOF.test(proof)
    ? 'qad_' + createHash('sha256').update(proof, 'utf8').digest('hex')
    : null
}
