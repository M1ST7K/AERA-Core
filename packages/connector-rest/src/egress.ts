import { isIP } from 'node:net'

/**
 * Outbound network policy for user-supplied API endpoints (SSRF protection).
 *
 * Default: HTTPS only, public unicast addresses only. An operator may explicitly allow exact
 * `host:port` endpoints (on-premise systems, local development); those may use plain HTTP and
 * private or loopback addresses. Link-local, cloud metadata, unspecified, multicast and reserved
 * ranges are never reachable, whatever the allowlist says.
 */
export type EgressPolicy = {
  allowlist: readonly string[]
  /** RFC 6052 network-specific NAT64 prefixes used by this deployment's resolver/network. */
  nat64Prefixes?: readonly string[]
}

export const DEFAULT_EGRESS_POLICY: EgressPolicy = { allowlist: [], nat64Prefixes: [] }

export type AddressClass = 'public' | 'private' | 'loopback' | 'forbidden'

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0)
}

const V4_RANGES: Array<[string, number, AddressClass]> = [
  ['0.0.0.0', 8, 'forbidden'],
  ['10.0.0.0', 8, 'private'],
  ['100.64.0.0', 10, 'private'],
  ['127.0.0.0', 8, 'loopback'],
  ['169.254.0.0', 16, 'forbidden'],
  ['172.16.0.0', 12, 'private'],
  ['192.0.0.0', 24, 'forbidden'],
  ['192.0.2.0', 24, 'forbidden'],
  ['192.88.99.0', 24, 'forbidden'],
  ['192.168.0.0', 16, 'private'],
  ['198.18.0.0', 15, 'forbidden'],
  ['198.51.100.0', 24, 'forbidden'],
  ['203.0.113.0', 24, 'forbidden'],
  ['224.0.0.0', 4, 'forbidden'],
  ['240.0.0.0', 4, 'forbidden'],
]

function classifyV4(ip: string): AddressClass {
  const value = ipv4ToInt(ip)
  for (const [base, bits, cls] of V4_RANGES) {
    const size = 2 ** (32 - bits)
    const start = ipv4ToInt(base)
    if (value >= start && value < start + size) return cls
  }
  return 'public'
}

/** Expands an IPv6 literal (with `::` and optional embedded IPv4) into 8 hextets. */
function ipv6Hextets(ip: string): number[] | null {
  let address = ip.toLowerCase().split('%')[0]!
  let tail: number[] = []
  const lastColon = address.lastIndexOf(':')
  const last = address.slice(lastColon + 1)
  if (last.includes('.')) {
    if (isIP(last) !== 4) return null
    const v = ipv4ToInt(last)
    tail = [Math.floor(v / 65_536), v % 65_536]
    address = address.slice(0, lastColon + 1)
    if (!address.endsWith('::')) address = address.slice(0, -1)
  }
  const [head, rest] = address.includes('::') ? address.split('::') : [address, undefined]
  const parse = (part: string | undefined) =>
    part ? part.split(':').filter((h) => h.length > 0) : []
  const left = parse(head)
  const right = parse(rest)
  const known = left.length + right.length + tail.length
  if (known > 8 || (rest === undefined && known !== 8)) return null
  const zeros = rest === undefined ? [] : new Array<string>(8 - known).fill('0')
  const hextets = [...left, ...zeros, ...right].map((h) => Number.parseInt(h, 16))
  if (hextets.some((h) => !Number.isFinite(h) || h < 0 || h > 0xffff)) return null
  return [...hextets, ...tail]
}

const NAT64_PREFIX_LENGTHS = new Set([32, 40, 48, 56, 64, 96])

function ipv6Bytes(ip: string): number[] | null {
  const h = ipv6Hextets(ip)
  if (!h || h.length !== 8) return null
  return h.flatMap((value) => [value >> 8, value & 255])
}

function parseNat64Prefix(value: string): { bytes: number[]; length: number } | null {
  const slash = value.lastIndexOf('/')
  if (slash <= 0) return null
  const address = value.slice(0, slash)
  const length = Number(value.slice(slash + 1))
  if (!NAT64_PREFIX_LENGTHS.has(length) || isIP(address) !== 6) return null
  const bytes = ipv6Bytes(address)
  if (!bytes) return null
  const prefixBytes = length / 8
  if (!bytes.slice(prefixBytes).every((byte) => byte === 0)) return null
  return { bytes, length }
}

function rfc6052EmbeddedV4(ip: string, prefixes: readonly string[]): string | null {
  const bytes = ipv6Bytes(ip)
  if (!bytes) return null
  for (const value of prefixes) {
    const prefix = parseNat64Prefix(value)
    if (!prefix) continue
    const prefixBytes = prefix.length / 8
    if (!bytes.slice(0, prefixBytes).every((byte, i) => byte === prefix.bytes[i])) continue
    if (prefix.length === 96) return bytes.slice(12, 16).join('.')
    // RFC 6052 reserves bits 64..71 (the u octet); an invalid encoding is blocked below.
    if (bytes[8] !== 0) return 'invalid'
    const beforeU = (64 - prefix.length) / 8
    const v4 = [...bytes.slice(prefixBytes, 8), ...bytes.slice(9, 9 + (4 - beforeU))]
    return v4.length === 4 ? v4.join('.') : 'invalid'
  }
  return null
}

function classifyV6(ip: string, nat64Prefixes: readonly string[] = []): AddressClass {
  const h = ipv6Hextets(ip)
  if (!h || h.length !== 8) return 'forbidden'
  const embeddedV4 = () => `${h[6]! >> 8}.${h[6]! & 255}.${h[7]! >> 8}.${h[7]! & 255}`
  if (h.every((x) => x === 0)) return 'forbidden'
  if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return 'loopback'
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d) and NAT64 (64:ff9b::a.b.c.d)
  // carry an IPv4 address that must be judged as such.
  if (h.slice(0, 5).every((x) => x === 0) && (h[5] === 0xffff || h[5] === 0))
    return classifyV4(embeddedV4())
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0))
    return classifyV4(embeddedV4())
  // RFC 8215 reserves 64:ff9b:1::/48 for local translation. Its embedding syntax is not
  // fixed, so public REST egress must treat the entire local-use range as non-public.
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 1) return 'forbidden'
  const translated = rfc6052EmbeddedV4(ip, nat64Prefixes)
  if (translated === 'invalid') return 'forbidden'
  if (translated) return classifyV4(translated)
  const first = h[0]!
  if ((first & 0xfe00) === 0xfc00) return 'private'
  if ((first & 0xffc0) === 0xfe80) return 'forbidden'
  if ((first & 0xffc0) === 0xfec0) return 'forbidden'
  if ((first & 0xff00) === 0xff00) return 'forbidden'
  if (first === 0x2001 && h[1] === 0x0db8) return 'forbidden'
  if (first === 0x2002) return 'forbidden'
  if (first === 0x2001 && h[1] === 0) return 'forbidden'
  return 'public'
}

export function classifyAddress(ip: string, nat64Prefixes: readonly string[] = []): AddressClass {
  const family = isIP(ip.split('%')[0]!)
  if (family === 4) return classifyV4(ip)
  if (family === 6) return classifyV6(ip, nat64Prefixes)
  return 'forbidden'
}

const FORBIDDEN_HOSTNAMES = [/^metadata$/, /^metadata\.google\.internal$/, /\.internal$/]
const LOCAL_HOSTNAMES = [/^localhost$/, /\.localhost$/, /\.local$/, /\.home\.arpa$/, /\.lan$/]

export type EgressDenial =
  | 'INVALID_URL'
  | 'SCHEME_NOT_ALLOWED'
  | 'CREDENTIALS_IN_URL'
  | 'HOST_NOT_ALLOWED'
  | 'ADDRESS_NOT_ALLOWED'

export class EgressError extends Error {
  constructor(readonly reason: EgressDenial) {
    super(`Outbound request blocked: ${reason}`)
    this.name = 'EgressError'
  }
}

export function endpointKey(url: URL): string {
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname
  return `${host.toLowerCase()}:${port}`
}

export function isAllowlisted(url: URL, policy: EgressPolicy): boolean {
  const key = endpointKey(url)
  return policy.allowlist.some((entry) => entry.toLowerCase() === key)
}

/** Static checks before any DNS resolution. */
export function assertUrlAllowed(url: URL, policy: EgressPolicy): void {
  if (url.username || url.password) throw new EgressError('CREDENTIALS_IN_URL')
  const allowlisted = isAllowlisted(url, policy)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowlisted))
    throw new EgressError('SCHEME_NOT_ALLOWED')
  const host = (url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname)
    .toLowerCase()
    // DNS accepts arbitrarily many trailing root dots; normalize every one before deny rules.
    .replace(/\.+$/, '')
  if (!host) throw new EgressError('INVALID_URL')
  if (FORBIDDEN_HOSTNAMES.some((p) => p.test(host))) throw new EgressError('HOST_NOT_ALLOWED')
  if (!allowlisted && LOCAL_HOSTNAMES.some((p) => p.test(host)))
    throw new EgressError('HOST_NOT_ALLOWED')
  if (isIP(host)) assertAddressAllowed(host, allowlisted, policy)
}

/** Checked for every resolved address at connect time, so DNS rebinding cannot slip through. */
export function assertAddressAllowed(
  address: string,
  allowlisted: boolean,
  policy: EgressPolicy = DEFAULT_EGRESS_POLICY,
): void {
  const cls = classifyAddress(address, policy.nat64Prefixes ?? [])
  if (cls === 'public') return
  if (cls === 'forbidden' || !allowlisted) throw new EgressError('ADDRESS_NOT_ALLOWED')
}

/**
 * Parses outbound policy. NAT64 prefixes are operator-known RFC 6052 network-specific prefixes;
 * the well-known prefix is always recognized without configuration.
 */
export function parseEgressAllowlist(
  raw: string | undefined,
  rawNat64Prefixes?: string,
): EgressPolicy {
  const allowlist = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
  for (const entry of allowlist)
    if (!/^[a-z0-9.-]+:\d{1,5}$|^\[?[0-9a-f:.]+\]?:\d{1,5}$/.test(entry))
      throw new Error(`Invalid egress allowlist entry "${entry}" (expected host:port)`)
  const nat64Prefixes = (rawNat64Prefixes ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
  for (const prefix of nat64Prefixes)
    if (!parseNat64Prefix(prefix))
      throw new Error(
        `Invalid NAT64 prefix "${prefix}" (expected canonical IPv6 /32,/40,/48,/56,/64,/96)`,
      )
  return {
    allowlist: allowlist.map((e) => e.replace(/^\[(.*)\](:\d+)$/, '$1$2')),
    nat64Prefixes,
  }
}
