import type { AskAeraLocale } from '@aera/contracts/ask-aera'
import type { WorkspaceRole } from '@aera/domain'
import { askTool, toolPermitted, type AskToolProjection } from './registry'

/**
 * Loopback executor (ADR-025, plan §2.1): a tool call is a GET of the existing cabinet route,
 * made in-process through the API app with the asker's own bearer token. The route itself checks
 * session, membership, permission, record scope and entitlement, exactly as for the cabinet; the
 * executor adds the registry pre-check, strict input validation, a timeout, row limits and a
 * minimal audit event (tool, state, rows; never arguments or values).
 */

export type LoopbackApp = {
  request: (input: string, init?: RequestInit) => Response | Promise<Response>
}

export type AskToolCallState = 'ok' | 'denied' | 'invalid' | 'not_found' | 'error' | 'timeout'

export type AskToolCallResult = {
  tool: string
  state: AskToolCallState
  projection: AskToolProjection | null
}

export type AskToolAudit = (event: {
  tool: string
  state: AskToolCallState
  rows: number
  truncated: boolean
}) => Promise<void> | void

export type AskLoopbackExecutor = {
  call(tool: string, args: unknown): Promise<AskToolCallResult>
}

export function createLoopbackExecutor(input: {
  app: LoopbackApp
  /** The asker's own `Authorization` header from the current request, never a service token. */
  authorization: string
  workspaceId: string
  actorId: string
  role: WorkspaceRole
  locale: AskAeraLocale
  at: Date
  audit?: AskToolAudit
}): AskLoopbackExecutor {
  const ctx = { locale: input.locale, at: input.at, actorId: input.actorId }
  const finish = async (
    tool: string,
    state: AskToolCallState,
    projection: AskToolProjection | null,
  ): Promise<AskToolCallResult> => {
    try {
      await input.audit?.({
        tool,
        state,
        rows: projection?.rows ?? 0,
        truncated: projection?.truncated ?? false,
      })
    } catch (error) {
      console.error(
        '[ask-agent] tool audit failed:',
        error instanceof Error ? error.name : 'unknown',
      )
    }
    return { tool, state, projection }
  }

  const executor: AskLoopbackExecutor = {
    async call(name, rawArgs) {
      const tool = askTool(name)
      if (!tool) return finish(name, 'invalid', null)
      if (!toolPermitted(tool, input.role)) return finish(name, 'denied', null)
      const parsed = tool.input.safeParse(rawArgs ?? {})
      if (!parsed.success) return finish(name, 'invalid', null)
      const args = parsed.data as Record<string, unknown>
      const { path, query } = tool.request(args, ctx)
      const search = new URLSearchParams(query).toString()
      const url = `http://aera.internal/v1/workspaces/${encodeURIComponent(input.workspaceId)}${path}${search ? `?${search}` : ''}`
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const response = await Promise.race([
          Promise.resolve(
            input.app.request(url, {
              method: 'GET',
              headers: { authorization: input.authorization, accept: 'application/json' },
              signal: controller.signal,
            }),
          ),
          new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), tool.limits.timeoutMs)
          }),
        ])
        if (response === 'timeout') {
          controller.abort()
          return finish(name, 'timeout', null)
        }
        if (response.status === 401 || response.status === 403) return finish(name, 'denied', null)
        if (response.status === 404) return finish(name, 'not_found', null)
        // A period longer than the plan's history is refused by the route: ask once more for
        // the longest window the plan has and say so, rather than answering nothing.
        const period = args['period'] as { days?: number } | undefined
        if (response.status === 400 && period?.days && period.days > HISTORY_FALLBACK_DAYS) {
          const retry = await executor.call(name, {
            ...args,
            period: { days: HISTORY_FALLBACK_DAYS },
          })
          retry.projection?.limitations.push(
            input.locale === 'ru'
              ? `Доступная история короче запрошенной: показаны ${HISTORY_FALLBACK_DAYS} дн.`
              : `Available history is shorter than asked: ${HISTORY_FALLBACK_DAYS} days shown.`,
          )
          return retry
        }
        if (!response.ok) return finish(name, 'error', null)
        const projection = tool.project(await response.json(), args, ctx)
        return finish(name, 'ok', projection)
      } catch (error) {
        console.error(
          '[ask-agent] tool failed:',
          name,
          error instanceof Error ? error.name : 'unknown',
        )
        return finish(name, 'error', null)
      } finally {
        if (timer) clearTimeout(timer)
      }
    },
  }
  return executor
}

/** The shortest history any plan keeps (MVP entitlement): a safe window to fall back to. */
const HISTORY_FALLBACK_DAYS = 90
