import { startRestFixture, type RestFixture } from '@aera/connector-testkit/rest-fixture'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  assertUrlAllowed,
  classifyAddress,
  EgressError,
  parseEgressAllowlist,
  type EgressPolicy,
} from './egress'
import { RestHttpError, safeGetJson } from './http'

const NONE: EgressPolicy = { allowlist: [] }

const denial = (url: string, policy: EgressPolicy = NONE) => {
  try {
    assertUrlAllowed(new URL(url), policy)
    return 'allowed'
  } catch (error) {
    return error instanceof EgressError ? error.reason : String(error)
  }
}

describe('address classification', () => {
  it.each([
    ['127.0.0.1', 'loopback'],
    ['127.255.0.9', 'loopback'],
    ['::1', 'loopback'],
    ['10.1.2.3', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.168.1.1', 'private'],
    ['100.64.0.1', 'private'],
    ['fc00::1', 'private'],
    ['fd12:3456::1', 'private'],
    ['169.254.169.254', 'forbidden'],
    ['169.254.0.1', 'forbidden'],
    ['fe80::1', 'forbidden'],
    ['0.0.0.0', 'forbidden'],
    ['::', 'forbidden'],
    ['224.0.0.1', 'forbidden'],
    ['255.255.255.255', 'forbidden'],
    ['ff02::1', 'forbidden'],
    ['192.0.2.10', 'forbidden'],
    ['2001:db8::1', 'forbidden'],
    ['::ffff:127.0.0.1', 'loopback'],
    ['::ffff:7f00:1', 'loopback'],
    ['::ffff:169.254.169.254', 'forbidden'],
    ['::ffff:a9fe:a9fe', 'forbidden'],
    ['::ffff:10.0.0.1', 'private'],
    ['64:ff9b::a9fe:a9fe', 'forbidden'],
    ['64:ff9b::127.0.0.1', 'loopback'],
    ['64:ff9b:1::1', 'forbidden'],
    ['64:ff9b:1:abcd::1', 'forbidden'],
    ['::127.0.0.1', 'loopback'],
    ['8.8.8.8', 'public'],
    ['172.32.0.1', 'public'],
    ['2606:4700:4700::1111', 'public'],
    ['not-an-ip', 'forbidden'],
  ])('%s is %s', (ip, expected) => {
    expect(classifyAddress(ip)).toBe(expected)
  })
})

describe('configured RFC 6052 NAT64 prefixes', () => {
  it.each([
    ['2606:4700::/32', '2606:4700:a9fe:a9fe::'],
    ['2606:4700:1200::/40', '2606:4700:12a9:fea9:fe::'],
    ['2606:4700:1234::/48', '2606:4700:1234:a9fe:a9:fe00::'],
    ['2606:4700:1234:5600::/56', '2606:4700:1234:56a9:fe:a9fe::'],
    ['2606:4700:1234:5678::/64', '2606:4700:1234:5678:a9:fea9:fe00:0'],
    ['2606:4700:1234:5678:9abc:def0::/96', '2606:4700:1234:5678:9abc:def0:a9fe:a9fe'],
  ])('%s blocks embedded metadata IPv4', (prefix, address) => {
    expect(classifyAddress(address, [prefix])).toBe('forbidden')
  })

  it('keeps public embedded IPv4 public', () => {
    expect(
      classifyAddress('2606:4700:1234:5678:9abc:def0:808:808', [
        '2606:4700:1234:5678:9abc:def0::/96',
      ]),
    ).toBe('public')
  })
})

describe('URL policy (SSRF)', () => {
  it.each([
    ['file:///etc/passwd', 'SCHEME_NOT_ALLOWED'],
    ['ftp://example.com/data.json', 'SCHEME_NOT_ALLOWED'],
    ['gopher://example.com/', 'SCHEME_NOT_ALLOWED'],
    ['http://api.example.com/v1', 'SCHEME_NOT_ALLOWED'],
    ['https://user:pass@api.example.com/', 'CREDENTIALS_IN_URL'],
    ['https://localhost/', 'HOST_NOT_ALLOWED'],
    ['https://api.localhost/', 'HOST_NOT_ALLOWED'],
    ['https://printer.local/', 'HOST_NOT_ALLOWED'],
    ['https://metadata.google.internal/computeMetadata/v1/', 'HOST_NOT_ALLOWED'],
    ['https://metadata.google.internal../computeMetadata/v1/', 'HOST_NOT_ALLOWED'],
    ['https://metadata.google.internal.../computeMetadata/v1/', 'HOST_NOT_ALLOWED'],
    ['https://metadata../', 'HOST_NOT_ALLOWED'],
    ['https://printer.local.../', 'HOST_NOT_ALLOWED'],
    ['https://localhost..', 'HOST_NOT_ALLOWED'],
    ['https://metadata/', 'HOST_NOT_ALLOWED'],
    ['https://169.254.169.254/latest/meta-data/', 'ADDRESS_NOT_ALLOWED'],
    ['https://127.0.0.1/', 'ADDRESS_NOT_ALLOWED'],
    ['https://2130706433/', 'ADDRESS_NOT_ALLOWED'],
    ['https://0x7f.1/', 'ADDRESS_NOT_ALLOWED'],
    ['https://[::1]/', 'ADDRESS_NOT_ALLOWED'],
    ['https://[::ffff:169.254.169.254]/', 'ADDRESS_NOT_ALLOWED'],
    ['https://10.0.0.5/', 'ADDRESS_NOT_ALLOWED'],
    ['https://192.168.0.10/', 'ADDRESS_NOT_ALLOWED'],
    ['https://[fd00::1]/', 'ADDRESS_NOT_ALLOWED'],
    ['https://0.0.0.0/', 'ADDRESS_NOT_ALLOWED'],
  ])('%s → %s', (url, reason) => {
    expect(denial(url)).toBe(reason)
  })

  it('allows public HTTPS endpoints', () => {
    expect(denial('https://api.example.com/v1')).toBe('allowed')
    expect(denial('https://8.8.8.8/')).toBe('allowed')
  })

  it('an exact host:port allowlist entry permits HTTP and private/loopback, nothing else', () => {
    const policy = parseEgressAllowlist('127.0.0.1:9100, erp.corp.local:8443')
    expect(denial('http://127.0.0.1:9100/api', policy)).toBe('allowed')
    expect(denial('http://127.0.0.1:9101/api', policy)).toBe('SCHEME_NOT_ALLOWED')
    expect(denial('https://127.0.0.1:9101/api', policy)).toBe('ADDRESS_NOT_ALLOWED')
    expect(denial('https://erp.corp.local:8443/', policy)).toBe('allowed')
    expect(denial('https://erp.corp.local/', policy)).toBe('HOST_NOT_ALLOWED')
    // Link-local / metadata stay unreachable even when explicitly allowlisted.
    const metadata = parseEgressAllowlist('169.254.169.254:80,metadata.google.internal:443')
    expect(denial('http://169.254.169.254/latest', metadata)).toBe('ADDRESS_NOT_ALLOWED')
    expect(denial('https://metadata.google.internal/', metadata)).toBe('HOST_NOT_ALLOWED')
  })

  it('rejects malformed allowlist and NAT64 prefix entries', () => {
    expect(() => parseEgressAllowlist('*')).toThrow()
    expect(() => parseEgressAllowlist('http://x:1')).toThrow()
    expect(() => parseEgressAllowlist(undefined, '2606:4700::/36')).toThrow()
    expect(() => parseEgressAllowlist(undefined, '2606:4700::1/32')).toThrow()
    expect(parseEgressAllowlist(undefined, '2606:4700:1234:5678::/64').nat64Prefixes).toEqual([
      '2606:4700:1234:5678::/64',
    ])
  })
})

describe('connect-time enforcement', () => {
  let fixture: RestFixture

  beforeAll(async () => {
    fixture = await startRestFixture({
      auth: { kind: 'bearer', token: 't' },
      resources: { '/v1/customers': { records: [{ id: 1 }], pagination: 'none' } },
    })
  })

  afterAll(async () => {
    await fixture.close()
  })

  const get = (
    url: string,
    policy: EgressPolicy,
    resolve?: (h: string) => Promise<Array<{ address: string; family: number }>>,
  ) =>
    safeGetJson({
      url: new URL(url),
      headers: { authorization: 'Bearer t' },
      policy,
      timeoutMs: 2_000,
      ...(resolve ? { resolve } : {}),
    }).then(
      (r) => r,
      (e: unknown) => e,
    )

  it('never opens a connection to a loopback endpoint that is not allowlisted', async () => {
    const before = fixture.requests.length
    const error = await get(`http://127.0.0.1:${fixture.port}/v1/customers`, NONE)
    expect(error).toBeInstanceOf(RestHttpError)
    expect((error as RestHttpError).failure).toBe('EGRESS_BLOCKED')
    expect(fixture.requests.length).toBe(before)
  })

  it('blocks DNS answers that point at internal addresses (rebinding)', async () => {
    const policy = { allowlist: [] }
    for (const answer of [
      [{ address: '127.0.0.1', family: 4 }],
      [{ address: '169.254.169.254', family: 4 }],
      [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.7', family: 4 },
      ],
      [{ address: '::ffff:127.0.0.1', family: 6 }],
    ]) {
      const error = await get('https://rebind.example/v1/customers', policy, async () => answer)
      expect(error, JSON.stringify(answer)).toBeInstanceOf(RestHttpError)
      expect((error as RestHttpError).failure).toBe('EGRESS_BLOCKED')
    }
  })

  it('blocks metadata hidden inside the deployment NAT64 prefix during DNS lookup', async () => {
    const policy = parseEgressAllowlist(undefined, '2606:4700:1234:5678:9abc:def0::/96')
    const error = await get('https://dns64.example/v1/customers', policy, async () => [
      { address: '2606:4700:1234:5678:9abc:def0:a9fe:a9fe', family: 6 },
    ])
    expect(error).toBeInstanceOf(RestHttpError)
    expect((error as RestHttpError).failure).toBe('EGRESS_BLOCKED')
  })

  it('follows same-origin redirects only', async () => {
    const policy = { allowlist: [`127.0.0.1:${fixture.port}`] }
    const ok = await get(`http://127.0.0.1:${fixture.port}/redirect-same`, policy)
    expect((ok as { status: number }).status).toBe(200)
    const cross = await get(`http://127.0.0.1:${fixture.port}/redirect-other`, policy)
    expect((cross as RestHttpError).failure).toBe('REDIRECT_BLOCKED')
  })

  it('bounds response size and time', async () => {
    const policy = { allowlist: [`127.0.0.1:${fixture.port}`] }
    const huge = await get(`http://127.0.0.1:${fixture.port}/huge`, policy)
    expect((huge as RestHttpError).failure).toBe('TOO_LARGE')
    const slow = await safeGetJson({
      url: new URL(`http://127.0.0.1:${fixture.port}/slow`),
      headers: {},
      policy,
      timeoutMs: 300,
    }).catch((e: unknown) => e)
    expect((slow as RestHttpError).failure).toBe('TIMEOUT')
  })

  it('transport errors never carry headers, secrets or query strings', async () => {
    const error = (await get(
      `http://127.0.0.1:${fixture.port}/redirect-other?api_key=super-secret`,
      { allowlist: [`127.0.0.1:${fixture.port}`] },
    )) as Error
    expect(error.message).not.toMatch(/super-secret|Bearer|api_key/)
  })
})
