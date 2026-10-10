import type {
  Workspace,
  WorkspaceInviteAcceptResult,
  WorkspaceStatus,
} from '@aera/domain'
import { MemoryTenantStore } from './repository'

class SerialQueue {
  private chain = Promise.resolve()

  enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.chain.then(operation, operation)
    this.chain = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}

/**
 * Demo/test store with the same lifecycle ordering guarantee as PostgreSQL.
 * Invite acceptance and status changes for one workspace share this outer queue, so tests cannot
 * observe membership activation after a completed suspension/deletion merely because the memory
 * adapter is faster than the production database.
 */
export class LifecycleMemoryTenantStore extends MemoryTenantStore {
  private readonly lifecycleQueues = new Map<string, SerialQueue>()

  private lifecycleQueue(workspaceId: string): SerialQueue {
    let queue = this.lifecycleQueues.get(workspaceId)
    if (!queue) {
      queue = new SerialQueue()
      this.lifecycleQueues.set(workspaceId, queue)
    }
    return queue
  }

  override async acceptWorkspaceInvite(input: {
    tokenHash: string
    userId: string
    email: string
    at: string
    maxMembers: number
  }): Promise<WorkspaceInviteAcceptResult> {
    const invite = await this.getWorkspaceInviteByTokenHash(input.tokenHash)
    if (!invite) return { outcome: 'NOT_FOUND' }

    return this.lifecycleQueue(invite.workspaceId).enqueue(async () => {
      const workspace = await (await this.forWorkspace(invite.workspaceId)).getWorkspace()
      if ((workspace.status ?? 'active') !== 'active') return { outcome: 'WORKSPACE_INACTIVE' }
      return super.acceptWorkspaceInvite(input)
    })
  }

  override async setWorkspaceStatus(
    workspaceId: string,
    status: WorkspaceStatus,
  ): Promise<Workspace | undefined> {
    return this.lifecycleQueue(workspaceId).enqueue(() => super.setWorkspaceStatus(workspaceId, status))
  }
}
