export const WORKSPACE_ROLES = ['owner', 'admin', 'member'] as const
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number]

export const WORKSPACE_PERMISSIONS = [
  'workspace.read',
  'workspace.update',
  'workspace.delete',
  'billing.manage',
  'members.read',
  'members.manage',
  'integrations.read',
  'integrations.manage',
  'analytics.read',
  'reports.read',
  'dashboard.layout.manage',
  /**
   * Teams, permission sets and who has which; owner only. Team membership widens `team` scope,
   * so an admin who manages teams could widen their own record access.
   */
  'access.manage',
] as const
export type WorkspacePermission = (typeof WORKSPACE_PERMISSIONS)[number]

const ALL: readonly WorkspacePermission[] = WORKSPACE_PERMISSIONS

const ROLE_PERMISSIONS: Readonly<Record<WorkspaceRole, readonly WorkspacePermission[]>> = {
  owner: ALL,
  admin: [
    'workspace.read',
    'workspace.update',
    'members.read',
    'members.manage',
    'integrations.read',
    'integrations.manage',
    'analytics.read',
    'reports.read',
    'dashboard.layout.manage',
  ],
  member: ['workspace.read', 'analytics.read', 'reports.read', 'dashboard.layout.manage'],
}

export function workspacePermissionsForRole(role: WorkspaceRole): readonly WorkspacePermission[] {
  return ROLE_PERMISSIONS[role]
}

export function workspaceRoleHasPermission(
  role: WorkspaceRole,
  permission: WorkspacePermission,
): boolean {
  return ROLE_PERMISSIONS[role].includes(permission)
}
