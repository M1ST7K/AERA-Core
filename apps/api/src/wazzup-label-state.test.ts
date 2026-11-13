import { describe, expect, it } from 'vitest'
import { oauthPkceChallenge } from './oauth-generic'
import { WAZZUP_LABEL_REDIRECT } from './wazzup-label-oauth'
import {
  WazzupLabelStateError,
  consumeWazzupLabelGrant,
  startWazzupLabelGrant,
  verifyWazzupLabelGrant,
  wazzupLabelGrantPkceVerifier,
  type WazzupLabelStateReplayStore,
} from './wazzup-label-state'

const config = {
  clientId: '00000000-0000-4000-8000-000000000001',
  redirectUri: WAZZUP_LABEL_REDIRECT,
  partnerEmail: 'fixture-partner@example.test',
  partnerPassword: 'fixture-partner-private',
}
const secret = 'server-only-state-secret-at-least-32-bytes'
const now = new Date('2026-11-13T15:00:00.000Z')
const workspace = 'ws_customer_one'
const owner = 'usr_customer_owner'

function started() {
  return startWazzupLabelGrant(config, secret, workspace, owner, now)
}
function store() {
  const consumed = new Map<string, string>()
  const repo: WazzupLabelStateReplayStore = {
    async consumeOAuthState(input) {
      if (
        input.provider !== 'wazzup-label' ||
        input.userId !== owner ||
        consumed.has(input.nonceHash)
      )
        return false
      consumed.set(input.nonceHash, input.expiresAt)
      return true
    },
  }
  return { repo, consumed }
}

describe('Wazzup Label encrypted OAuth state / PKCE / durable replay', () => {
  it('never exposes owner, workspace, password or PKCE verifier in the authorize URL', () => {
    const grant = started()
    const url = new URL(grant.authorizeUrl)
    expect(url.origin + url.pathname).toBe('https://tech.wazzup24.com/v2/oauth/authorize')
    expect(url.searchParams.get('scope')).toBe('transport,crm')
    expect(url.searchParams.get('client_id')).toBe(config.clientId)
    expect(url.searchParams.get('redirect_uri')).toBe(WAZZUP_LABEL_REDIRECT)
    expect(url.searchParams.get('state')).toBe(grant.state)
    expect(url.searchParams.get('state')?.startsWith('wz1.')).toBe(true)
    for (const privateValue of [owner, workspace, grant.nonce, config.partnerPassword, secret])
      expect(grant.authorizeUrl).not.toContain(privateValue)

    const verifier = wazzupLabelGrantPkceVerifier(grant.state, secret)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('code_challenge')).toBe(oauthPkceChallenge(verifier))
    expect(grant.authorizeUrl).not.toContain(verifier)
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(verifier).toBe(wazzupLabelGrantPkceVerifier(grant.state, secret))
  })

  it('binds the callback to signed authenticated owner, provider, nonce and exact workspace', () => {
    const grant = started()
    const state = verifyWazzupLabelGrant(grant.state, secret, owner, grant.nonce, now)
    expect(state).toEqual({
      v: 1,
      p: 'wazzup-label',
      w: workspace,
      u: owner,
      n: grant.nonce,
      exp: now.getTime() + 10 * 60_000,
    })
    expect(() =>
      verifyWazzupLabelGrant(grant.state, secret, 'usr_intruder', grant.nonce, now),
    ).toThrow(WazzupLabelStateError)
    expect(() => verifyWazzupLabelGrant(grant.state, secret, owner, 'x'.repeat(43), now)).toThrow(
      WazzupLabelStateError,
    )
    expect(() =>
      verifyWazzupLabelGrant(
        grant.state,
        'different-32-byte-server-secret-for-test',
        owner,
        grant.nonce,
        now,
      ),
    ).toThrow(WazzupLabelStateError)
  })

  it('fails closed on expiry, malformed/tampered state, missing nonce and wrong provider domain', () => {
    const grant = started()
    const expired = new Date(now.getTime() + 10 * 60_000)
    expect(() => verifyWazzupLabelGrant(grant.state, secret, owner, grant.nonce, expired)).toThrow(
      WazzupLabelStateError,
    )
    for (const changed of [
      grant.state + '.extra',
      grant.state.replace(/^wz1/, 'legacy'),
      grant.state.slice(0, -8) + 'tampered',
      'wz1.notbase64#.foo.bar',
      'wz1.AA.AA.AA',
      'a'.repeat(1025),
    ]) {
      expect(() => verifyWazzupLabelGrant(changed, secret, owner, grant.nonce, now)).toThrow(
        WazzupLabelStateError,
      )
    }
    expect(() => verifyWazzupLabelGrant(grant.state, secret, owner, '', now)).toThrow(
      WazzupLabelStateError,
    )
  })

  it('consumes state once in the existing workspace repository without storing plaintext', async () => {
    const grant = started()
    const state = verifyWazzupLabelGrant(grant.state, secret, owner, grant.nonce, now)
    const { repo, consumed } = store()
    await consumeWazzupLabelGrant(state, repo, now)
    expect(consumed.size).toBe(1)
    const [nonceHash] = [...consumed.keys()]
    expect(nonceHash).toMatch(/^[a-f0-9]{64}$/)
    expect(nonceHash).not.toContain(grant.nonce)
    expect(JSON.stringify([...consumed])).not.toContain(grant.state)
    await expect(consumeWazzupLabelGrant(state, repo, now)).rejects.toThrow(WazzupLabelStateError)
  })

  it('rejects concurrent replay and does not consume expired state', async () => {
    const grant = started()
    const state = verifyWazzupLabelGrant(grant.state, secret, owner, grant.nonce, now)
    const { repo, consumed } = store()
    const outcomes = await Promise.allSettled([
      consumeWazzupLabelGrant(state, repo, now),
      consumeWazzupLabelGrant(state, repo, now),
    ])
    expect(outcomes.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
    expect(outcomes.filter((x) => x.status === 'rejected')).toHaveLength(1)
    expect(consumed.size).toBe(1)
    const fresh = store()
    await expect(
      consumeWazzupLabelGrant(state, fresh.repo, new Date(now.getTime() + 10 * 60_000)),
    ).rejects.toThrow(WazzupLabelStateError)
    expect(fresh.consumed.size).toBe(0)
  })

  it('rejects invalid initial owner and workspace before constructing an OAuth link', () => {
    expect(() => startWazzupLabelGrant(config, secret, '!', owner, now)).toThrow(
      WazzupLabelStateError,
    )
    expect(() => startWazzupLabelGrant(config, secret, workspace, '!', now)).toThrow(
      WazzupLabelStateError,
    )
    expect(() => startWazzupLabelGrant(config, 'short', workspace, owner, now)).toThrow(
      WazzupLabelStateError,
    )
  })
})
