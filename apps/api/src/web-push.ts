import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from 'node:crypto'

/** Push services browsers use; subscriptions to any other host are refused (no SSRF). */
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^push\.services\.mozilla\.com$/,
  /^web\.push\.apple\.com$/,
  /(^|\.)push\.apple\.com$/,
  /(^|\.)notify\.windows\.com$/,
]

export type PushSubscriptionInput = { endpoint: string; p256dh: string; auth: string }
export type VapidKeys = { publicKey: string; privateKey: string }

const b64url = (bytes: Buffer) => bytes.toString('base64url')
const fromB64url = (text: string) => Buffer.from(text, 'base64url')

export function isPushEndpoint(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      url.protocol === 'https:' && !url.port && PUSH_HOSTS.some((host) => host.test(url.hostname))
    )
  } catch {
    return false
  }
}

/** Validates a browser PushSubscription: allowed endpoint, P-256 public key, 16-byte secret. */
export function parseSubscription(body: Record<string, unknown>): PushSubscriptionInput | null {
  const keys = body['keys'] as Record<string, unknown> | undefined
  const endpoint = body['endpoint']
  const p256dh = keys?.['p256dh']
  const auth = keys?.['auth']
  if (typeof endpoint !== 'string' || endpoint.length > 1024 || !isPushEndpoint(endpoint))
    return null
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return null
  const publicKey = fromB64url(p256dh)
  const secret = fromB64url(auth)
  if (publicKey.length !== 65 || publicKey[0] !== 4 || secret.length !== 16) return null
  return { endpoint, p256dh, auth }
}

/** A new VAPID key pair: raw uncompressed public key and PKCS#8 private key, base64url. */
export function generateVapidKeys(): VapidKeys {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' })
  const raw = Buffer.concat([Buffer.from([4]), fromB64url(jwk.x!), fromB64url(jwk.y!)])
  return {
    publicKey: b64url(raw),
    privateKey: b64url(privateKey.export({ format: 'der', type: 'pkcs8' })),
  }
}

function hkdf(salt: Buffer, ikm: Buffer, info: Buffer, length: number): Buffer {
  const prk = createHmac('sha256', salt).update(ikm).digest()
  return createHmac('sha256', prk)
    .update(Buffer.concat([info, Buffer.from([1])]))
    .digest()
    .subarray(0, length)
}

/** RFC 8291 "aes128gcm" payload encryption for one subscription. */
export function encryptPayload(
  subscription: Pick<PushSubscriptionInput, 'p256dh' | 'auth'>,
  plaintext: Buffer,
  /** Test seam: a fixed sender key and salt make the output reproducible. */
  fixed?: { privateKey: Buffer; salt: Buffer },
): Buffer {
  const ephemeral = createECDH('prime256v1')
  if (fixed) ephemeral.setPrivateKey(fixed.privateKey)
  else ephemeral.generateKeys()
  const salt = fixed?.salt ?? randomBytes(16)
  const uaPublic = fromB64url(subscription.p256dh)
  const asPublic = ephemeral.getPublicKey()
  const shared = ephemeral.computeSecret(uaPublic)
  const ikm = hkdf(
    fromB64url(subscription.auth),
    shared,
    Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]),
    32,
  )
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16)
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12)
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const body = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ])
  const header = Buffer.alloc(21)
  salt.copy(header, 0)
  header.writeUInt32BE(4096, 16)
  header.writeUInt8(asPublic.length, 20)
  return Buffer.concat([header, asPublic, body])
}

/** RFC 8292 VAPID authorization header for the endpoint's push service. */
export function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  now: Date,
): string {
  const header = b64url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const claims = b64url(
    Buffer.from(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor(now.getTime() / 1000) + 12 * 3600,
        sub: subject,
      }),
    ),
  )
  const key = createPrivateKey({ key: fromB64url(keys.privateKey), format: 'der', type: 'pkcs8' })
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), {
    key,
    dsaEncoding: 'ieee-p1363',
  })
  return `vapid t=${header}.${claims}.${b64url(signature)}, k=${keys.publicKey}`
}

/** Checks that a stored public key still matches its private key (guards a corrupted row). */
export function vapidKeysMatch(keys: VapidKeys): boolean {
  try {
    const jwk = createPublicKey(
      createPrivateKey({ key: fromB64url(keys.privateKey), format: 'der', type: 'pkcs8' }),
    ).export({ format: 'jwk' })
    return (
      b64url(Buffer.concat([Buffer.from([4]), fromB64url(jwk.x!), fromB64url(jwk.y!)])) ===
      keys.publicKey
    )
  } catch {
    return false
  }
}

export type PushResult = 'sent' | 'gone' | 'failed'

/**
 * Sends one encrypted notification. A 404/410 answer means the browser dropped the subscription,
 * so the caller deletes it; anything else non-2xx is a transient failure.
 */
export async function sendWebPush(
  subscription: PushSubscriptionInput,
  payload: unknown,
  options: {
    keys: VapidKeys
    subject: string
    now: Date
    urgency?: 'normal' | 'high'
    fetch?: typeof fetch
  },
): Promise<PushResult> {
  if (!isPushEndpoint(subscription.endpoint)) return 'gone'
  const body = encryptPayload(subscription, Buffer.from(JSON.stringify(payload)))
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis)
  const response = await doFetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      authorization: vapidAuthorization(
        subscription.endpoint,
        options.keys,
        options.subject,
        options.now,
      ),
      'content-encoding': 'aes128gcm',
      'content-type': 'application/octet-stream',
      ttl: '86400',
      urgency: options.urgency ?? 'normal',
    },
    body: new Uint8Array(body),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null)
  if (!response) return 'failed'
  if (response.status === 404 || response.status === 410) return 'gone'
  return response.ok ? 'sent' : 'failed'
}
