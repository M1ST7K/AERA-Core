#!/usr/bin/env node

/**
 * Safe read-only AERA MCP pre-publication probe.
 * Never creates OAuth clients, starts authorization, calls business-data tools or prints secrets.
 * Opt-in: AERA_MCP_SMOKE_ORIGIN=https://api.aera-platform.ru
 * Optional: AERA_MCP_SMOKE_BEARER=<dedicated synthetic review access token>
 */
const raw = process.env.AERA_MCP_SMOKE_ORIGIN?.trim()
if (!raw) {
  console.error('Set AERA_MCP_SMOKE_ORIGIN explicitly before running this probe.')
  process.exitCode = 2
} else {
  await run(raw).catch((error) => {
    console.error('AERA MCP smoke FAILED:', error instanceof Error ? error.message : 'unknown error')
    process.exitCode = 1
  })
}

async function run(originText) {
  const url = new URL(originText)
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password)
    throw new Error('Smoke origin must be a clean HTTPS origin')
  const origin = url.origin
  const resource = `${origin}/v1/mcp`
  const scopes = ['metrics.read', 'funnel.read', 'signals.read', 'ask.read']

  const send = async (path, options = {}) => {
    const response = await fetch(new URL(path, origin), {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
      headers: { accept: 'application/json', 'cache-control': 'no-store', ...options.headers },
    })
    return response
  }
  const json = async (path) => {
    const response = await send(path)
    if (!response.ok) throw new Error(`GET ${path} returned HTTP ${response.status}`)
    const value = await response.json()
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error(`GET ${path} did not return a JSON object`)
    return value
  }
  const protectedResourcePath = '/.well-known/oauth-protected-resource/v1/mcp'
  const protectedResource = await json(protectedResourcePath)
  if (protectedResource.resource !== resource ||
      !Array.isArray(protectedResource.authorization_servers) ||
      !protectedResource.authorization_servers.includes(origin) ||
      !scopes.every((scope) => protectedResource.scopes_supported?.includes(scope)))
    throw new Error('Protected-resource discovery does not advertise AERA MCP and all four read scopes')
  console.log('PASS protected-resource discovery')

  const auth = await json('/.well-known/oauth-authorization-server')
  if (auth.issuer !== origin ||
      auth.authorization_endpoint !== `${origin}/v1/oauth/mcp/authorize` ||
      auth.token_endpoint !== `${origin}/v1/oauth/mcp/token` ||
      auth.registration_endpoint !== `${origin}/v1/oauth/mcp/register` ||
      !auth.code_challenge_methods_supported?.includes('S256') ||
      !auth.token_endpoint_auth_methods_supported?.includes('none'))
    throw new Error('OAuth discovery is missing issuer, DCR, PKCE or public client token auth')
  console.log('PASS authorization-server discovery')

  const rpc = (method, params = {}, bearer) => send('/v1/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
        ...params,
      },
    }),
  })

  const denied = await rpc('tools/list')
  if (denied.status !== 401 ||
      !(denied.headers.get('www-authenticate') ?? '').includes(`resource_metadata="${origin}${protectedResourcePath}"`))
    throw new Error('Unauthenticated MCP must return 401 with OAuth discovery challenge')
  console.log('PASS unauthenticated OAuth challenge')

  const token = process.env.AERA_MCP_SMOKE_BEARER?.trim()
  if (!token) {
    console.log('SKIP authorized discovery (no dedicated synthetic reviewer token provided)')
    return
  }
  if (/[\s\r\n]/.test(token)) throw new Error('Invalid reviewer token format')
  const discovery = await rpc('server/discover', {}, token)
  if (!discovery.ok) throw new Error(`Authenticated server/discover returned HTTP ${discovery.status}`)
  const discovered = await discovery.json()
  if (!discovered.result?.supportedVersions?.includes('2026-07-28'))
    throw new Error('Authenticated MCP does not advertise 2026-07-28')
  console.log('PASS authenticated discovery')

  const response = await rpc('tools/list', {}, token)
  if (!response.ok) throw new Error(`Authenticated tools/list returned HTTP ${response.status}`)
  const body = await response.json()
  const tools = body.result?.tools
  if (!Array.isArray(tools) || tools.length < 1 || tools.length > 4)
    throw new Error('Expected 1-4 tools scoped by reviewer grant')
  const expected = {
    get_metrics: 'metrics.read',
    get_funnel: 'funnel.read',
    get_signals: 'signals.read',
    ask_aera: 'ask.read',
  }
  const seen = new Set()
  for (const tool of tools) {
    if (!Object.hasOwn(expected, tool.name) || seen.has(tool.name))
      throw new Error('Unexpected or repeated tool advertised')
    seen.add(tool.name)
    if (tool.annotations?.readOnlyHint !== true ||
        tool.annotations?.destructiveHint !== false ||
        !tool.securitySchemes?.some(
          (scheme) => scheme.type === 'oauth2' && scheme.scopes?.includes(expected[tool.name]),
        ))
      throw new Error(`Tool ${tool.name} does not have safe OAuth/read-only annotations`)
  }
  console.log(`PASS scoped read-only tools/list (${tools.length} tools)`)
}
