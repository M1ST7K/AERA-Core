import type { AuthService } from '@aera/auth'
import type { SellerProfile, SellerProfileStore } from '@aera/db'
import { workspaceRoleHasPermission, type WorkspacePermission } from '@aera/domain'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'
import type { TeamTenantStore } from './team'

/**
 * «Реквизиты продавца»: the workspace's own legal details that its quotes and invoices print.
 * Checksums are not enforced (foreign sellers exist); only shape is.
 */

const FIELDS: Record<
  Exclude<keyof SellerProfile, 'updatedAt' | 'legalName'>,
  { pattern: RegExp | null; max: number }
> = {
  taxId: { pattern: /^(\d{10}|\d{12})$/, max: 12 },
  kpp: { pattern: /^\d{9}$/, max: 9 },
  ogrn: { pattern: /^(\d{13}|\d{15})$/, max: 15 },
  address: { pattern: null, max: 500 },
  bankName: { pattern: null, max: 200 },
  bik: { pattern: /^\d{9}$/, max: 9 },
  account: { pattern: /^\d{20}$/, max: 20 },
  correspondentAccount: { pattern: /^\d{20}$/, max: 20 },
  signer: { pattern: null, max: 200 },
  vatNote: { pattern: null, max: 200 },
}

export function registerSellerProfileRoutes(
  app: Hono<Env>,
  deps: {
    auth: AuthService
    store: TeamTenantStore
    sellers: SellerProfileStore
    now?: () => Date
  },
) {
  const now = deps.now ?? (() => new Date())

  const access = async (c: Context<Env>, permission: WorkspacePermission) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId') ?? ''
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: permission })
    return workspaceId
  }

  const path = '/workspaces/:workspaceId/commerce/seller'

  app.get(path, async (c) => {
    const workspaceId = await access(c, 'commerce.read')
    return c.json({ seller: await deps.sellers.get(workspaceId) })
  })

  app.put(path, async (c) => {
    const workspaceId = await access(c, 'commerce.manage')
    const body = await jsonObject(c)
    const problems: Record<string, string> = {}
    const legalName = typeof body['legalName'] === 'string' ? body['legalName'].trim() : ''
    if (!legalName || legalName.length > 300) problems['legalName'] = 'REQUIRED'
    const profile: SellerProfile = {
      legalName,
      taxId: null,
      kpp: null,
      ogrn: null,
      address: null,
      bankName: null,
      bik: null,
      account: null,
      correspondentAccount: null,
      signer: null,
      vatNote: null,
      updatedAt: now().toISOString(),
    }
    for (const [key, rule] of Object.entries(FIELDS) as Array<
      [keyof typeof FIELDS, (typeof FIELDS)[keyof typeof FIELDS]]
    >) {
      const raw = body[key]
      if (raw === undefined || raw === null || raw === '') continue
      const value =
        typeof raw === 'string' ? (rule.pattern ? raw.replace(/\s/g, '') : raw.trim()) : ''
      // eslint-disable-next-line no-control-regex -- control characters never belong on a document
      if (!value || value.length > rule.max || /[\u0000-\u001f\u007f]/.test(value)) {
        problems[key] = 'INVALID'
        continue
      }
      if (rule.pattern && !rule.pattern.test(value)) {
        problems[key] = 'INVALID'
        continue
      }
      profile[key] = value
    }
    if (Object.keys(problems).length)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', problems)
    await deps.sellers.put(workspaceId, profile)
    return c.json({ seller: profile })
  })
}
