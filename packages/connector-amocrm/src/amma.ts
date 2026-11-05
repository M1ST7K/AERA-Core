import { ConnectorError } from '@aera/connector-sdk'
import { amoBaseUrl, type AmoZone } from './config'
import type { AmoTransport } from './transport'

/**
 * amoCRM Amma agents API (https://www.amocrm.ru/developers/content/amma/amma-agents-api).
 * An agent is an external MCP server that Amma calls on behalf of an amoCRM user. Only an
 * integration with the «Амма» scope may create one, and only on accounts where Amma is enabled;
 * every other outcome fails closed with a typed code, never a guess.
 */

export const AMMA_TRANSPORTS = ['streamable-http', 'sse'] as const
export type AmmaTransport = (typeof AMMA_TRANSPORTS)[number]

/** amoCRM fills these with the run context; an integration may not set them. */
export const AMMA_RESERVED_HEADERS = ['x-account-id', 'x-user-id', 'x-context'] as const

/** Per integration (2) and per account across integrations (10), disabled agents included. */
export const AMMA_AGENT_LIMITS = { perIntegration: 2, perAccount: 10 } as const

const LIMITS = {
  name: 255,
  description: 1024,
  aiInstructions: 1024,
  systemPrompt: 10_000,
  url: 2048,
  headerName: 128,
  headerValue: 1024,
}

export type AmmaAgentInput = {
  name: string
  description: string
  systemPrompt: string
  aiInstructions?: string
  mcp: { url: string; transport?: AmmaTransport; headers?: Readonly<Record<string, string>> }
}

export type AmmaAgent = {
  id: string
  name: string
  isActive: boolean
  mcp: { url: string; transport: AmmaTransport; hasHeaders: boolean }
}

export type AmmaErrorCode =
  | 'AMMA_INVALID_INPUT'
  | 'AMMA_AUTH_FAILED'
  | 'AMMA_UNAVAILABLE'
  | 'AMMA_SCOPE_MISSING'
  | 'AMMA_REJECTED'
  | 'AMMA_NOT_FOUND'
  | 'AMMA_PROVIDER_UNAVAILABLE'
  | 'AMMA_SCHEMA_CHANGED'

export class AmmaError extends Error {
  constructor(
    readonly code: AmmaErrorCode,
    /** Provider validation codes (`NotBlank`, `Url`, `Choice`, `Invalid`) with their paths; never values. */
    readonly validation: ReadonlyArray<{ path: string; code: string }> = [],
  ) {
    super(code)
    this.name = 'AmmaError'
  }
}

export function isAmmaError(error: unknown): error is AmmaError {
  return error instanceof AmmaError
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEADER_NAME = /^[A-Za-z0-9-]{1,128}$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/

function publicHttps(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false
  const host = url.hostname
  // amoCRM must reach it from the internet: no loopback, private or single-label hosts.
  if (!host.includes('.') || host === 'localhost' || host.endsWith('.local')) return false
  if (/^(\d+\.){3}\d+$/.test(host) || host.startsWith('[')) return false
  return true
}

const text = (value: string, max: number) =>
  value.trim().length > 0 && value.length <= max && !CONTROL.test(value.replace(/[\n\t]/g, ''))

/** The batch body for `POST /api/v4/amma/agents`; throws AMMA_INVALID_INPUT before any request. */
export function ammaAgentBody(input: AmmaAgentInput): unknown[] {
  const transport = input.mcp.transport ?? 'streamable-http'
  if (!text(input.name, LIMITS.name) || !text(input.description, LIMITS.description))
    throw new AmmaError('AMMA_INVALID_INPUT')
  if (!text(input.systemPrompt, LIMITS.systemPrompt)) throw new AmmaError('AMMA_INVALID_INPUT')
  if (input.aiInstructions !== undefined && !text(input.aiInstructions, LIMITS.aiInstructions))
    throw new AmmaError('AMMA_INVALID_INPUT')
  if (input.mcp.url.length > LIMITS.url || !publicHttps(input.mcp.url))
    throw new AmmaError('AMMA_INVALID_INPUT')
  if (!(AMMA_TRANSPORTS as readonly string[]).includes(transport))
    throw new AmmaError('AMMA_INVALID_INPUT')
  const headers = input.mcp.headers ?? {}
  for (const [name, value] of Object.entries(headers)) {
    if (
      !HEADER_NAME.test(name) ||
      (AMMA_RESERVED_HEADERS as readonly string[]).includes(name.toLowerCase())
    )
      throw new AmmaError('AMMA_INVALID_INPUT')
    if (value.length < 1 || value.length > LIMITS.headerValue || CONTROL.test(value))
      throw new AmmaError('AMMA_INVALID_INPUT')
  }
  return [
    {
      name: input.name.trim(),
      description: input.description.trim(),
      system_prompt: input.systemPrompt.trim(),
      ...(input.aiInstructions !== undefined
        ? { ai_instructions: input.aiInstructions.trim() }
        : {}),
      mcp: {
        url: input.mcp.url,
        transport,
        ...(Object.keys(headers).length > 0 ? { headers: { ...headers } } : {}),
      },
      is_active: true,
    },
  ]
}

function validationOf(body: unknown): Array<{ path: string; code: string }> {
  const out: Array<{ path: string; code: string }> = []
  const list =
    body && typeof body === 'object' ? (body as Record<string, unknown>)['validation-errors'] : null
  if (!Array.isArray(list)) return out
  for (const item of list.slice(0, 20)) {
    const errors =
      item && typeof item === 'object' ? (item as Record<string, unknown>)['errors'] : null
    if (!Array.isArray(errors)) continue
    for (const error of errors.slice(0, 20)) {
      const entry = error && typeof error === 'object' ? (error as Record<string, unknown>) : {}
      const code = entry['code']
      const path = entry['path']
      if (
        typeof code === 'string' &&
        /^[A-Za-z]{1,40}$/.test(code) &&
        typeof path === 'string' &&
        /^[A-Za-z0-9_.[\]-]{1,120}$/.test(path)
      )
        out.push({ path, code })
    }
  }
  return out
}

function failure(status: number, body: unknown): AmmaError {
  if (status === 401) return new AmmaError('AMMA_AUTH_FAILED')
  if (status === 402) return new AmmaError('AMMA_UNAVAILABLE')
  if (status === 403) return new AmmaError('AMMA_SCOPE_MISSING')
  if (status === 404) return new AmmaError('AMMA_NOT_FOUND')
  if (status === 400) return new AmmaError('AMMA_REJECTED', validationOf(body))
  if (status === 429 || status >= 500) return new AmmaError('AMMA_PROVIDER_UNAVAILABLE')
  return new AmmaError('AMMA_SCHEMA_CHANGED')
}

function agentOf(value: unknown): AmmaAgent {
  const item = value && typeof value === 'object' ? (value as Record<string, unknown>) : null
  const mcp =
    item?.['mcp'] && typeof item['mcp'] === 'object'
      ? (item['mcp'] as Record<string, unknown>)
      : null
  const id = item?.['id']
  if (
    !item ||
    !mcp ||
    typeof id !== 'string' ||
    !UUID.test(id) ||
    typeof item['name'] !== 'string' ||
    typeof mcp['url'] !== 'string'
  )
    throw new AmmaError('AMMA_SCHEMA_CHANGED')
  const transport = mcp['transport'] === 'sse' ? 'sse' : 'streamable-http'
  return {
    id,
    name: item['name'].slice(0, 255),
    isActive: item['is_active'] !== false,
    mcp: { url: mcp['url'], transport, hasHeaders: mcp['has_headers'] === true },
  }
}

export type AmmaAccount = { subdomain: string; zone: AmoZone; accessToken: string }

async function call(transport: AmoTransport, request: Parameters<AmoTransport>[0]) {
  try {
    return await transport(request)
  } catch (error) {
    if (error instanceof ConnectorError) throw new AmmaError('AMMA_PROVIDER_UNAVAILABLE')
    throw error
  }
}

const headersFor = (token: string) => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/hal+json',
})

/** Creates one agent. All-or-nothing on the amoCRM side; the token is used for this call only. */
export async function createAmmaAgent(
  transport: AmoTransport,
  account: AmmaAccount,
  input: AmmaAgentInput,
): Promise<AmmaAgent> {
  const body = ammaAgentBody(input)
  const response = await call(transport, {
    url: `${amoBaseUrl(account)}/api/v4/amma/agents`,
    method: 'POST',
    headers: headersFor(account.accessToken),
    body: JSON.stringify(body),
  })
  if (response.status !== 201 && response.status !== 200)
    throw failure(response.status, response.body)
  const embedded =
    response.body && typeof response.body === 'object'
      ? (response.body as Record<string, unknown>)['_embedded']
      : null
  const agents =
    embedded && typeof embedded === 'object'
      ? (embedded as Record<string, unknown>)['agents']
      : null
  if (!Array.isArray(agents) || agents.length !== 1) throw new AmmaError('AMMA_SCHEMA_CHANGED')
  return agentOf(agents[0])
}

/** Deletes an agent this integration created. A missing agent counts as already deleted. */
export async function deleteAmmaAgent(
  transport: AmoTransport,
  account: AmmaAccount,
  agentId: string,
): Promise<void> {
  if (!UUID.test(agentId)) throw new AmmaError('AMMA_INVALID_INPUT')
  const response = await call(transport, {
    url: `${amoBaseUrl(account)}/api/v4/amma/agents/${agentId}`,
    method: 'DELETE',
    headers: headersFor(account.accessToken),
  })
  if (response.status === 204 || response.status === 404) return
  throw failure(response.status, response.body)
}
