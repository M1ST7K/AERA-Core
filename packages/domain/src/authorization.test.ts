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
    expect(workspaceRoleHasPermission('admin', 'billing.manage')).toBe(false)
    expect(workspaceRoleHasPermission('admin', 'commerce.manage')).toBe(true)
    expect(workspaceRoleHasPermission('admin', 'workspace.delete')).toBe(false)
  })

  it('keeps members on analytics, reports and their own dashboard layout', () => {
    expect(workspaceRoleHasPermission('member', 'analytics.read')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'reports.read')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'dashboard.layout.manage')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'integrations.read')).toBe(false)
    expect(workspaceRoleHasPermission('member', 'commerce.read')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'commerce.manage')).toBe(false)
    expect(workspaceRoleHasPermission('member', 'billing.manage')).toBe(false)
    expect(workspaceRoleHasPermission('member', 'workspace.update')).toBe(false)
  })
})
