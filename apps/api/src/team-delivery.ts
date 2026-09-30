export type WorkspaceInvitationMessage = {
  email: string
  inviterName: string
  workspaceName: string
  role: 'admin' | 'member'
  token: string
  expiresAt: string
}

export interface WorkspaceInvitationDelivery {
  sendWorkspaceInvitation(message: WorkspaceInvitationMessage): Promise<void>
}

export class MemoryWorkspaceInvitationDelivery implements WorkspaceInvitationDelivery {
  readonly invitations: WorkspaceInvitationMessage[] = []

  async sendWorkspaceInvitation(message: WorkspaceInvitationMessage): Promise<void> {
    this.invitations.push({ ...message })
  }
}
