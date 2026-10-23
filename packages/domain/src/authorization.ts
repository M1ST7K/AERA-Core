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
  'tasks.read',
  'tasks.write',
  'tasks.delete',
  'tasks.assign',
  'notes.read',
  'notes.write',
  'notes.delete',
  'activities.read',
  'activities.write',
  'search.read',
  'imports.create',
  'imports.read',
  'exports.create',
  'duplicates.read',
  'duplicates.merge',
  'bulk.apply',
  'attachments.read',
  'attachments.write',
  'views.manage',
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
    'tasks.read',
    'tasks.write',
    'tasks.delete',
    'tasks.assign',
    'notes.read',
    'notes.write',
    'notes.delete',
    'activities.read',
    'activities.write',
    'search.read',
    'imports.create',
    'imports.read',
    'exports.create',
    'duplicates.read',
    'duplicates.merge',
    'bulk.apply',
    'attachments.read',
    'attachments.write',
    'views.manage',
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
    'tasks.read',
    'tasks.write',
    'notes.read',
    'notes.write',
    'activities.read',
    'search.read',
    'duplicates.read',
    'attachments.read',
    'attachments.write',
    'views.manage',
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

/** Lowest role that may perform the action. Shown when a request is denied. */
export function minimumRoleForPermission(permission: WorkspacePermission): WorkspaceRole {
  if (workspaceRoleHasPermission('member', permission)) return 'member'
  if (workspaceRoleHasPermission('admin', permission)) return 'admin'
  return 'owner'
}
