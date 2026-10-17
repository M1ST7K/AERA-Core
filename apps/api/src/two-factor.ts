import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import type {
  AuthService,
  AuthStore,
  SecondFactor,
  StoredTwoFactor,
  TwoFactorStore,
} from '@aera/auth'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { RateLimiter } from './rate-limit'

const STEP_SECONDS = 30
const DIGITS = 6
const RECOVERY_CODES = 10
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function base32Encode(bytes: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31]
  return out
}

export function base32Decode(text: string): Buffer {
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const char of text.replace(/=+$/, '').toUpperCase()) {
    const index = BASE32.indexOf(char)
    if (index < 0) throw new Error('invalid base32')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

/** RFC 6238 TOTP (HMAC-SHA1, 30 s, 6 digits) — what Google Authenticator and others use. */
export function totp(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const digest = createHmac('sha1', secret).update(counter).digest()
  const offset = digest[digest.length - 1]! & 15
  const binary = digest.readUInt32BE(offset) & 0x7fffffff
  return String(binary % 10 ** DIGITS).padStart(DIGITS, '0')
}

function sameCode(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(code.replace(/[\s-]/g, '').toLowerCase()).digest('hex')
}

function newRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODES }, () => {
    const raw = base32Encode(randomBytes(5)).toLowerCase().slice(0, 8)
    return `${raw.slice(0, 4)}-${raw.slice(4)}`
  })
}

/**
 * Authenticator-app second factor. The TOTP secret is sealed with the server credentials key
 * (AES-256-GCM, user id as AAD) so a database copy alone cannot generate codes.
 */
export class TwoFactorService implements SecondFactor {
  private readonly key: Buffer

  constructor(
    private readonly store: TwoFactorStore,
    private readonly users: Pick<AuthStore, 'getUser'>,
    keyBase64: string | undefined,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.key = keyBase64 ? Buffer.from(keyBase64, 'base64') : randomBytes(32)
    if (this.key.length !== 32) throw new Error('Two-factor key must be 32 bytes')
  }

  private seal(userId: string, secret: Buffer): StoredTwoFactor['secret'] {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    cipher.setAAD(Buffer.from(`totp:${userId}`))
    const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()])
    return {
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }
  }

  private open(row: StoredTwoFactor): Buffer {
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(row.secret.iv, 'base64'))
    decipher.setAAD(Buffer.from(`totp:${row.userId}`))
    decipher.setAuthTag(Buffer.from(row.secret.tag, 'base64'))
    return Buffer.concat([
      decipher.update(Buffer.from(row.secret.ciphertext, 'base64')),
      decipher.final(),
    ])
  }

  private currentStep(): number {
    return Math.floor(this.now().getTime() / 1000 / STEP_SECONDS)
  }

  /** The matching step within ±1 step of now that is newer than the last used one, or null. */
  private matchingStep(row: StoredTwoFactor, code: string): number | null {
    const digits = code.replace(/\s/g, '')
    if (!/^\d{6}$/.test(digits)) return null
    const secret = this.open(row)
    const now = this.currentStep()
    for (const step of [now - 1, now, now + 1]) {
      if (row.lastUsedStep !== null && step <= row.lastUsedStep) continue
      if (sameCode(totp(secret, step), digits)) return step
    }
    return null
  }

  async status(userId: string) {
    const row = await this.store.getTwoFactor(userId)
    return {
      enabled: Boolean(row?.enabledAt),
      recoveryCodesLeft: row?.enabledAt ? row.recoveryCodeHashes.length : 0,
    }
  }

  async isRequired(userId: string): Promise<boolean> {
    return Boolean((await this.store.getTwoFactor(userId))?.enabledAt)
  }

  async verify(userId: string, code: string): Promise<boolean> {
    const row = await this.store.getTwoFactor(userId)
    if (!row?.enabledAt) return false
    const at = this.now().toISOString()
    const step = this.matchingStep(row, code)
    if (step !== null) {
      await this.store.saveTwoFactor({ ...row, lastUsedStep: step, updatedAt: at })
      return true
    }
    const hash = hashRecoveryCode(code)
    if (!row.recoveryCodeHashes.includes(hash)) return false
    await this.store.saveTwoFactor({
      ...row,
      recoveryCodeHashes: row.recoveryCodeHashes.filter((item) => item !== hash),
      updatedAt: at,
    })
    return true
  }

  /** Starts (or restarts) enrolment with a fresh secret; refused while 2FA is already on. */
  async setup(userId: string): Promise<{ secret: string; otpauthUrl: string }> {
    const existing = await this.store.getTwoFactor(userId)
    if (existing?.enabledAt)
      throw new HttpError(409, 'TWO_FACTOR_ALREADY_ENABLED', 'errors.twoFactor.alreadyEnabled')
    const user = await this.users.getUser(userId)
    const secret = randomBytes(20)
    await this.store.saveTwoFactor({
      userId,
      secret: this.seal(userId, secret),
      enabledAt: null,
      lastUsedStep: null,
      recoveryCodeHashes: [],
      updatedAt: this.now().toISOString(),
    })
    const encoded = base32Encode(secret)
    const label = encodeURIComponent(`AERA:${user?.email ?? userId}`)
    return {
      secret: encoded,
      otpauthUrl: `otpauth://totp/${label}?secret=${encoded}&issuer=AERA&algorithm=SHA1&digits=6&period=30`,
    }
  }

  /** Confirms enrolment with the first code and returns the one-time recovery codes. */
  async enable(userId: string, code: string): Promise<{ recoveryCodes: string[] }> {
    const row = await this.store.getTwoFactor(userId)
    if (!row || row.enabledAt)
      throw new HttpError(409, 'TWO_FACTOR_NOT_PENDING', 'errors.twoFactor.notPending')
    const step = this.matchingStep(row, code)
    if (step === null)
      throw new HttpError(400, 'INVALID_TWO_FACTOR_CODE', 'errors.auth.INVALID_TWO_FACTOR_CODE')
    const recoveryCodes = newRecoveryCodes()
    const at = this.now().toISOString()
    await this.store.saveTwoFactor({
      ...row,
      enabledAt: at,
      lastUsedStep: step,
      recoveryCodeHashes: recoveryCodes.map(hashRecoveryCode),
      updatedAt: at,
    })
    return { recoveryCodes }
  }

  async disable(userId: string, code: string): Promise<void> {
    if (!(await this.verify(userId, code)))
      throw new HttpError(400, 'INVALID_TWO_FACTOR_CODE', 'errors.auth.INVALID_TWO_FACTOR_CODE')
    await this.store.deleteTwoFactor(userId)
  }

  async regenerateRecoveryCodes(
    userId: string,
    code: string,
  ): Promise<{ recoveryCodes: string[] }> {
    if (!(await this.verify(userId, code)))
      throw new HttpError(400, 'INVALID_TWO_FACTOR_CODE', 'errors.auth.INVALID_TWO_FACTOR_CODE')
    const row = (await this.store.getTwoFactor(userId))!
    const recoveryCodes = newRecoveryCodes()
    await this.store.saveTwoFactor({
      ...row,
      recoveryCodeHashes: recoveryCodes.map(hashRecoveryCode),
      updatedAt: this.now().toISOString(),
    })
    return { recoveryCodes }
  }
}

export function registerTwoFactorRoutes(
  app: Hono<Env>,
  options: { auth: AuthService; twoFactor: TwoFactorService; now?: () => Date },
): void {
  // Six digits are guessable at scale; bound code checks per account.
  const attempts = new RateLimiter(options.now ?? (() => new Date()), 10, 15 * 60_000)
  const user = async (c: Context<Env>) =>
    (await options.auth.resolveAccess(bearer(c.req.header('authorization')))).userId
  const code = async (c: Context<Env>, userId: string) => {
    if (!attempts.allow(userId)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const value = (await jsonObject(c))['code']
    if (typeof value !== 'string' || value.length < 6 || value.length > 32)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { code: 'INVALID' })
    return value
  }

  app.get('/me/two-factor', async (c) => c.json(await options.twoFactor.status(await user(c))))
  app.post('/me/two-factor/setup', async (c) =>
    c.json(await options.twoFactor.setup(await user(c))),
  )
  app.post('/me/two-factor/enable', async (c) => {
    const userId = await user(c)
    return c.json(await options.twoFactor.enable(userId, await code(c, userId)))
  })
  app.post('/me/two-factor/disable', async (c) => {
    const userId = await user(c)
    await options.twoFactor.disable(userId, await code(c, userId))
    return c.json({ enabled: false })
  })
  app.post('/me/two-factor/recovery-codes', async (c) => {
    const userId = await user(c)
    return c.json(await options.twoFactor.regenerateRecoveryCodes(userId, await code(c, userId)))
  })
}
