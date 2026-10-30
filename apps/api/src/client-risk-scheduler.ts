import type { ClientRiskEpisodeStore } from '@aera/db'
import { workspaceRoleHasPermission, type WorkspaceMembership } from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import { crmIdentityAccess, runClientRiskActions, type ClientRiskDeps } from './client-risk'
import type { NotificationCenter } from './notifications'
import type { Lang } from './telegram-text'

type TeamRepository = WorkspaceRepository & {
  listTeamMemberships?: () => Promise<WorkspaceMembership[]>
  clientRiskEpisodes?: ClientRiskEpisodeStore
}

export type ClientRiskSchedulerOptions = ClientRiskDeps & {
  tenantStore: TenantStore
  center: NotificationCenter
  isFrozen?: (workspaceId: string) => Promise<boolean>
  now?: () => Date
  intervalMs?: number
}

const PUSH_BODY_MAX_BYTES = 1024

export function boundedClientRiskPushBody(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= PUSH_BODY_MAX_BYTES) return text
  const suffix = '…'
  const limit = PUSH_BODY_MAX_BYTES - Buffer.byteLength(suffix, 'utf8')
  let bytes = 0
  let result = ''
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf8')
    if (bytes + charBytes > limit) break
    result += char
    bytes += charBytes
  }
  return `${result}${suffix}`
}

/** One deterministic pass: create manager tasks and surface cabinet/push risk signals. */
export async function runClientRiskSweep(
  options: ClientRiskSchedulerOptions,
  at: Date,
): Promise<void> {
  for (const workspaceId of await options.tenantStore.listWorkspaceIds()) {
    try {
      if (await options.isFrozen?.(workspaceId)) continue
      const repo = (await options.tenantStore.forWorkspace(workspaceId)) as TeamRepository
      const workspace = await repo.getWorkspace()
      if ((workspace.status ?? 'active') !== 'active' || !repo.listTeamMemberships) continue
      if (!repo.clientRiskEpisodes) throw new Error('Client risk episode store is unavailable')
      const members = (await repo.listTeamMemberships()).filter((item) => item.status === 'active')
      if (!members.length) continue
      const lang: Lang = workspace.locale?.toLowerCase().startsWith('en') ? 'en' : 'ru'
      const activeUsers = new Set(members.map((item) => item.userId))

      const signals = await runClientRiskActions(
        {
          commerce: options.commerce,
          crm: options.crm,
          ...(options.desk ? { desk: options.desk } : {}),
          ...(options.policies ? { policies: options.policies } : {}),
          episodes: repo.clientRiskEpisodes,
          isActiveMember: async (userId) => activeUsers.has(userId),
        },
        repo,
        workspace,
        lang,
        at,
      )
      if (!signals.length) continue

      for (const member of members) {
        if (!workspaceRoleHasPermission(member.role, 'commerce.read')) continue
        const visible = await crmIdentityAccess(
          options.policies,
          workspaceId,
          member.userId,
          member.role,
        )
        for (const signal of signals.filter(({ item }) => visible(item))) {
          await options.center.notify({
            userId: member.userId,
            workspaceId,
            kind: 'signal',
            title: signal.title,
            body: boundedClientRiskPushBody(signal.body),
            link: signal.link,
            dedupKey: signal.key,
            urgent: true,
          })
        }
      }
    } catch (error) {
      console.error(
        '[client-risk] workspace sweep failed:',
        error instanceof Error ? error.message : 'unknown',
      )
    }
  }
}

export function startClientRiskScheduler(options: ClientRiskSchedulerOptions): () => void {
  const now = options.now ?? (() => new Date())
  let running = false
  const sweep = async () => {
    if (running) return
    running = true
    try {
      await runClientRiskSweep(options, now())
    } catch (error) {
      console.error(
        '[client-risk] sweep failed:',
        error instanceof Error ? error.message : 'unknown',
      )
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void sweep(), options.intervalMs ?? 10 * 60_000)
  timer.unref()
  const first = setTimeout(() => void sweep(), 30_000)
  first.unref()
  return () => {
    clearInterval(timer)
    clearTimeout(first)
  }
}
