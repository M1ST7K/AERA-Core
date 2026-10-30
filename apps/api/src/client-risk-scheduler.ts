import {
  clientRiskReasonText,
  workspaceRoleHasPermission,
  type WorkspaceMembership,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import {
  clientRiskEpisodeKey,
  crmIdentityAccess,
  loadClientRisk,
  runClientRiskActions,
  type ClientRiskDeps,
} from './client-risk'
import type { NotificationCenter } from './notifications'
import type { Lang } from './telegram-text'

type TeamRepository = WorkspaceRepository & {
  listTeamMemberships?: () => Promise<WorkspaceMembership[]>
}

export type ClientRiskSchedulerOptions = ClientRiskDeps & {
  tenantStore: TenantStore
  center: NotificationCenter
  isFrozen?: (workspaceId: string) => Promise<boolean>
  now?: () => Date
  intervalMs?: number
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
      const members = (await repo.listTeamMemberships()).filter((item) => item.status === 'active')
      if (!members.length) continue
      const lang: Lang = workspace.locale?.toLowerCase().startsWith('en') ? 'en' : 'ru'
      const activeUsers = new Set(members.map((item) => item.userId))

      await runClientRiskActions(
        {
          commerce: options.commerce,
          crm: options.crm,
          ...(options.desk ? { desk: options.desk } : {}),
          ...(options.policies ? { policies: options.policies } : {}),
          isActiveMember: async (userId) => activeUsers.has(userId),
        },
        repo,
        workspace,
        lang,
        at,
      )

      const { items } = await loadClientRisk(options, repo, workspace, at)
      const risky = items.filter((item) => item.state === 'churn_risk')
      if (!risky.length) continue

      for (const member of members) {
        if (!workspaceRoleHasPermission(member.role, 'commerce.read')) continue
        const visible = await crmIdentityAccess(
          options.policies,
          workspaceId,
          member.userId,
          member.role,
        )
        for (const item of risky.filter(visible)) {
          const reasons = item.reasons.map((reason) => clientRiskReasonText(reason, lang)).join('; ')
          await options.center.notify({
            userId: member.userId,
            workspaceId,
            kind: 'signal',
            title: lang === 'en' ? 'Client at risk of churn' : 'Клиент в риске оттока',
            body: reasons,
            link: `/records/${item.ref.type === 'company' ? 'organizations' : 'people'}/${item.ref.id}`,
            dedupKey: clientRiskEpisodeKey(item),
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
