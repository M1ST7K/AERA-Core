import { describe, expect, it } from 'vitest'
import {
  WORKSPACE_PERMISSIONS,
  workspacePermissionsForRole,
  workspaceRoleHasPermission,
} from './authorization'

describe('workspace authorization matrix', () => {
  it('gives owner every permission', () => {
    expect(workspacePermissionsForRole('owner')).toEqual(WORKSPACE_PERMISSIONS)
  })

  it('lets admins run operations but not billing or destructive ownership actions', () => {
    expect(workspaceRoleHasPermission('admin', 'workspace.update')).toBe(true)
    expect(workspaceRoleHasPermission('admin', 'members.manage')).toBe(true)
    expect(workspaceRoleHasPermission('admin', 'integrations.manage')).toBe(true)
    expect(workspaceRoleHasPermission('admin', 'investigations.manage')).toBe(true)
    expect(workspaceRoleHasPermission('admin', 'billing.manage')).toBe(false)
    expect(workspaceRoleHasPermission('admin', 'workspace.delete')).toBe(false)
  })

  it('lets members collaborate on Investigations without management authority', () => {
    expect(workspaceRoleHasPermission('member', 'analytics.read')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'reports.read')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'dashboard.layout.manage')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'investigations.read')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'investigations.contribute')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'investigations.manage')).toBe(false)
    expect(workspaceRoleHasPermission('member', 'integrations.read')).toBe(false)
    expect(workspaceRoleHasPermission('member', 'workspace.update')).toBe(false)
  })
})
