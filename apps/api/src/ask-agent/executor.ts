import type { AskAeraLocale } from '@aera/contracts/ask-aera'
import type { WorkspacePermission, WorkspaceRole } from '@aera/domain'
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
  /** The route's own JSON, for Core-side previews only; never sent to the model as is. */
  raw?: unknown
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
        const raw = await response.json()
        const projection = tool.project(raw, args, ctx)
        return { ...(await finish(name, 'ok', projection)), raw }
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

// ── Writes (ADR-025 step 7): internal T1 actions behind a confirmed pending action ────────────

/**
 * The only writes Ask can carry out, each through its existing cabinet route. `requires` is the
 * route's own gate; the route re-checks it (and record access) on confirm, so a role lost after
 * the proposal fails closed. Nothing here sends anything to a client.
 */
export const ASK_WRITE_TOOLS = {
  'tasks.create': {
    requires: ['tasks.write'],
    request: (args: Record<string, unknown>) => ({
      path: '/tasks',
      body: {
        title: args['title'],
        type: 'todo',
        ...(args['dueAt'] ? { dueAt: args['dueAt'] } : {}),
        ...(args['dealId']
          ? { associations: [{ entityType: 'deal', entityId: args['dealId'] }] }
          : {}),
      },
    }),
    href: (body: Record<string, unknown>) => {
      const id = (body['task'] as { id?: unknown } | undefined)?.id ?? body['id']
      return typeof id === 'string' ? `/work/tasks/${encodeURIComponent(id)}` : null
    },
  },
  'reminders.create': {
    requires: ['tasks.write'],
    request: (args: Record<string, unknown>) => ({
      path: '/tasks',
      body: { title: args['title'], type: 'todo', dueAt: args['dueAt'], reminderMinutes: 0 },
    }),
    href: (body: Record<string, unknown>) => {
      const id = (body['task'] as { id?: unknown } | undefined)?.id ?? body['id']
      return typeof id === 'string' ? `/work/tasks/${encodeURIComponent(id)}` : null
    },
  },
  'deal.move': {
    requires: ['crm.write'],
    request: (args: Record<string, unknown>) => ({
      path: `/crm/deals/${encodeURIComponent(String(args['dealId']))}/stage`,
      body: { stageId: args['stageId'], expectedVersion: args['expectedVersion'] },
    }),
    href: (_body: Record<string, unknown>, args?: Record<string, unknown>) =>
      args?.['dealId'] ? `/work/records/deal/${encodeURIComponent(String(args['dealId']))}` : null,
  },
  'deal.set_amount': {
    requires: ['crm.write'],
    method: 'PATCH',
    request: (args: Record<string, unknown>) => ({
      path: `/crm/deals/${encodeURIComponent(String(args['dealId']))}`,
      body: { amountMinor: args['amountMinor'], expectedVersion: args['expectedVersion'] },
    }),
    href: (_body: Record<string, unknown>, args?: Record<string, unknown>) =>
      args?.['dealId'] ? `/work/records/deal/${encodeURIComponent(String(args['dealId']))}` : null,
  },
  'calendar.create': {
    requires: ['sales.write'],
    request: (args: Record<string, unknown>) => ({
      path: '/calendar/events',
      // No guest fields: the event stays in the person's own calendar, no invitation is sent.
      body: {
        title: args['title'],
        kind: 'meeting',
        startsAt: args['startsAt'],
        endsAt: args['endsAt'],
        ...(args['dealId'] ? { dealId: args['dealId'] } : {}),
      },
    }),
    href: () => '/sales/calendar',
  },
  'broadcast.draft': {
    requires: ['crm.write'],
    // POST /broadcasts only creates a draft; /start is never called from Ask.
    request: (args: Record<string, unknown>) => ({
      path: '/broadcasts',
      body: {
        name: args['name'],
        channel: args['channel'],
        body: args['text'],
        ...(args['subject'] ? { subject: args['subject'] } : {}),
        segment: {},
      },
    }),
    href: () => '/marketing',
  },
  'notes.create': {
    requires: ['notes.write'],
    request: (args: Record<string, unknown>) => ({
      path: '/notes',
      body: {
        body: args['body'],
        associations: [{ entityType: 'deal', entityId: args['dealId'] }],
      },
    }),
    href: (_body: Record<string, unknown>, args?: Record<string, unknown>) =>
      args?.['dealId'] ? `/work/records/deal/${encodeURIComponent(String(args['dealId']))}` : null,
  },
} as const satisfies Record<
  string,
  {
    requires: readonly WorkspacePermission[]
    method?: 'PATCH'
    request: (args: Record<string, unknown>) => { path: string; body: Record<string, unknown> }
    href: (body: Record<string, unknown>, args?: Record<string, unknown>) => string | null
  }
>

export type AskWriteTool = keyof typeof ASK_WRITE_TOOLS

export type AskWriteOutcome =
  | { state: 'done'; href: string | null }
  | { state: 'denied' | 'conflict' | 'not_found' | 'invalid' }
  /** Timeout or a 5xx: the write may or may not have happened; never retried blindly. */
  | { state: 'unknown' }

/**
 * Runs a claimed action through its route as the same person, once: the idempotency key is
 * the proposal id and the `askOrigin` binding marks the change as AI-proposed, user-confirmed.
 */
export async function executeAskWrite(input: {
  app: LoopbackApp & {
    request: (input: string, init?: RequestInit, env?: unknown) => Response | Promise<Response>
  }
  authorization: string
  workspaceId: string
  actorId: string
  proposalId: string
  tool: AskWriteTool
  args: Record<string, unknown>
  timeoutMs?: number
}): Promise<AskWriteOutcome> {
  const definition = ASK_WRITE_TOOLS[input.tool]
  const { path, body } = definition.request(input.args)
  const url = `http://aera.internal/v1/workspaces/${encodeURIComponent(input.workspaceId)}${path}`
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const response = await Promise.race([
      Promise.resolve(
        input.app.request(
          url,
          {
            method: ('method' in definition ? definition.method : undefined) ?? 'POST',
            headers: {
              authorization: input.authorization,
              'content-type': 'application/json',
              'idempotency-key': `ask_${input.proposalId}`,
            },
            body: JSON.stringify(body),
          },
          { askOrigin: { proposalId: input.proposalId, actorId: input.actorId } },
        ),
      ),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), input.timeoutMs ?? 8_000)
      }),
    ])
    if (response === 'timeout') return { state: 'unknown' }
    if (response.status === 401 || response.status === 403) return { state: 'denied' }
    if (response.status === 404) return { state: 'not_found' }
    if (response.status === 409) return { state: 'conflict' }
    if (response.status >= 400 && response.status < 500) return { state: 'invalid' }
    if (!response.ok) return { state: 'unknown' }
    const json = (await response.json().catch(() => ({}))) as Record<string, unknown>
    const href = (
      definition.href as (b: Record<string, unknown>, a?: Record<string, unknown>) => string | null
    )(json, input.args)
    return { state: 'done', href }
  } catch {
    return { state: 'unknown' }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// ── Sends to clients (ADR-025 step 8, risk T2) ─────────────────────────────────────────────────

/** Most recipients one confirmation may reach (owner decision 2026-11-19). */
export const ASK_SEND_MAX_RECIPIENTS = 20

/**
 * Writes that reach clients, one request per recipient on an existing send route. The text is
 * the exact text on the card; the claim makes the whole action one-shot, and every recipient
 * request carries its own idempotency key.
 */
export const ASK_SEND_TOOLS = {
  'inbox.reply': {
    requires: ['crm.write'],
    requests: (args: Record<string, unknown>) =>
      ((args['conversationIds'] as string[]) ?? []).map((id) => ({
        path: `/inbox/conversations/${encodeURIComponent(id)}/messages`,
        body: { text: args['text'] },
      })),
    href: '/sales/chats',
  },
  'reminders.send': {
    requires: ['commerce.write'],
    requests: (args: Record<string, unknown>) =>
      ((args['invoiceIds'] as string[]) ?? []).map((id) => ({
        path: `/payment-reminders/${encodeURIComponent(id)}`,
        body: { subject: args['subject'], text: args['text'] },
      })),
    href: '/money',
  },
} as const satisfies Record<
  string,
  {
    requires: readonly WorkspacePermission[]
    requests: (
      args: Record<string, unknown>,
    ) => Array<{ path: string; body: Record<string, unknown> }>
    href: string
  }
>

export type AskSendTool = keyof typeof ASK_SEND_TOOLS

export type AskSendOutcome = {
  state: 'done' | 'partial' | 'failed' | 'denied' | 'unknown'
  sent: number
  failed: number
  /** Recipients not attempted after a stop (lost permission or an unknown outcome). */
  notSent: number
  href: string
}

/**
 * Sends one by one. A refused recipient is counted and the rest continue; a lost permission
 * stops; a timeout or 5xx stops with `unknown` and is never retried — the person checks first.
 */
export async function executeAskSend(input: {
  app: Parameters<typeof executeAskWrite>[0]['app']
  authorization: string
  workspaceId: string
  actorId: string
  proposalId: string
  tool: AskSendTool
  args: Record<string, unknown>
  timeoutMs?: number
}): Promise<AskSendOutcome> {
  const definition = ASK_SEND_TOOLS[input.tool]
  const requests = definition.requests(input.args).slice(0, ASK_SEND_MAX_RECIPIENTS)
  let sent = 0
  let failed = 0
  for (const [index, request] of requests.entries()) {
    const url = `http://aera.internal/v1/workspaces/${encodeURIComponent(input.workspaceId)}${request.path}`
    let timer: ReturnType<typeof setTimeout> | undefined
    let status: number | 'timeout'
    try {
      const response = await Promise.race([
        Promise.resolve(
          input.app.request(
            url,
            {
              method: 'POST',
              headers: {
                authorization: input.authorization,
                'content-type': 'application/json',
                'idempotency-key': `ask_${input.proposalId}_${index + 1}`,
              },
              body: JSON.stringify(request.body),
            },
            { askOrigin: { proposalId: input.proposalId, actorId: input.actorId } },
          ),
        ),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), input.timeoutMs ?? 10_000)
        }),
      ])
      status = response === 'timeout' ? 'timeout' : response.status
    } catch {
      status = 'timeout'
    } finally {
      if (timer) clearTimeout(timer)
    }
    const rest = requests.length - index - 1
    if (status === 'timeout' || status >= 500)
      return { state: 'unknown', sent, failed, notSent: rest, href: definition.href }
    if (status === 401 || status === 403)
      return { state: 'denied', sent, failed, notSent: rest + 1, href: definition.href }
    if (status >= 200 && status < 300) sent += 1
    else failed += 1
  }
  return {
    state: failed === 0 ? 'done' : sent === 0 ? 'failed' : 'partial',
    sent,
    failed,
    notSent: 0,
    href: definition.href,
  }
}
