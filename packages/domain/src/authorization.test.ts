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
    expect(workspaceRoleHasPermission('admin', 'sales.manage')).toBe(true)
  })

  it('keeps members on analytics, reports and their own dashboard layout', () => {
    expect(workspaceRoleHasPermission('member', 'analytics.read')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'reports.read')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'dashboard.layout.manage')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'analytics.export')).toBe(false)
    expect(workspaceRoleHasPermission('member', 'analytics.views.manage')).toBe(false)
    expect(workspaceRoleHasPermission('member', 'integrations.read')).toBe(false)
    expect(workspaceRoleHasPermission('member', 'commerce.read')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'commerce.manage')).toBe(false)
    expect(workspaceRoleHasPermission('member', 'billing.manage')).toBe(false)
    expect(workspaceRoleHasPermission('member', 'workspace.update')).toBe(false)
    expect(workspaceRoleHasPermission('member', 'records.read')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'records.write')).toBe(false)
    expect(workspaceRoleHasPermission('member', 'records.delete')).toBe(false)
    expect(workspaceRoleHasPermission('member', 'sales.read')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'sales.send')).toBe(true)
    expect(workspaceRoleHasPermission('member', 'sales.manage')).toBe(false)
  })

  it('lets admins change records and keeps delete off a member', () => {
    expect(workspaceRoleHasPermission('admin', 'records.delete')).toBe(true)
    expect(workspaceRoleHasPermission('admin', 'records.write')).toBe(true)
    expect(workspaceRoleHasPermission('owner', 'records.read')).toBe(true)
  })
})
