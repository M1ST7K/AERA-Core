import { createPublicKey, createVerify } from 'node:crypto'

/** Rejects private keys and anything that is not a PEM public key. */
export function assertPublicKeyPem(pem: string): void {
  if (pem.includes('PRIVATE KEY') || pem.includes('<')) {
    throw new Error('SSO_KEY_INVALID')
  }
  const key = createPublicKey(pem)
  if (key.type !== 'public') throw new Error('SSO_KEY_INVALID')
}

export type VerifiedAssertion = {
  subject: string
  assertionId: string
  expiresAt: string
}

/**
 * Accepts only an RS256 compact assertion signed by the stored IdP public key.
 * XML, including a pasted SAML blob, is never treated as success.
 */
export function verifySignedAssertion(
  publicKeyPem: string,
  compact: string,
  now: Date,
  expected: { issuer: string; audience: string },
): VerifiedAssertion | null {
  if (compact.includes('<') || /saml/i.test(compact) || compact.includes(' ')) return null
  const parts = compact.split('.')
  if (parts.length !== 3) return null
  const [encodedHeader, encodedPayload, encodedSignature] = parts
  if (!encodedHeader || !encodedPayload || !encodedSignature) return null
  let header: { alg?: unknown }
  let payload: { iss?: unknown; aud?: unknown; sub?: unknown; jti?: unknown; exp?: unknown }
  try {
    header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8')) as {
      alg?: unknown
    }
    payload = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8'),
    ) as typeof payload
  } catch {
    return null
  }
  if (header.alg !== 'RS256') return null
  const verifier = createVerify('RSA-SHA256')
  verifier.update(`${encodedHeader}.${encodedPayload}`)
  verifier.end()
  const signatureOk = verifier.verify(publicKeyPem, Buffer.from(encodedSignature, 'base64url'))
  if (!signatureOk) return null
  if (payload.iss !== expected.issuer || payload.aud !== expected.audience) return null
  if (typeof payload.sub !== 'string' || payload.sub.length === 0 || payload.sub.length > 254)
    return null
  if (typeof payload.jti !== 'string' || payload.jti.length === 0 || payload.jti.length > 200)
    return null
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null
  if (payload.exp * 1000 <= now.getTime()) return null
  return {
    subject: payload.sub,
    assertionId: payload.jti,
    expiresAt: new Date(payload.exp * 1000).toISOString(),
  }
}
