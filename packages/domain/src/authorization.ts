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
  'analytics.export',
  'analytics.views.manage',
  'reports.read',
  'dashboard.layout.manage',
  'records.read',
  'records.write',
  'records.delete',
  'sales.read',
  'sales.write',
  'sales.send',
  'sales.manage',
  'customerLifecycle.read',
  'customerLifecycle.message',
  'customerLifecycle.spend',
  /** The workspace's own customer documents. Distinct from `billing.manage` (AERA SaaS plan). */
  'commerce.read',
  'commerce.manage',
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
    'analytics.export',
    'analytics.views.manage',
    'reports.read',
    'dashboard.layout.manage',
    'records.read',
    'records.write',
    'records.delete',
    'sales.read',
    'sales.write',
    'sales.send',
    'sales.manage',
    'customerLifecycle.read',
    'customerLifecycle.message',
    'customerLifecycle.spend',
    'commerce.read',
    'commerce.manage',
  ],
  member: [
    'workspace.read',
    'analytics.read',
    'reports.read',
    'dashboard.layout.manage',
    'records.read',
    'sales.read',
    'sales.write',
    'sales.send',
    'customerLifecycle.read',
    'commerce.read',
  ],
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
