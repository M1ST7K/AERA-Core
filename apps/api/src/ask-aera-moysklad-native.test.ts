import type { AskMoyskladNativeRow, DrizzleAskMoyskladNativeStore } from '@aera/db'
import type { WorkspaceRole } from '@aera/domain'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { HttpError, type Env } from './http'
import {
  ASK_MOYSKLAD_NATIVE_CONFIRMATION,
  projectMoyskladNativeRow,
  validMoyskladNativeConsentBody,
  validMoyskladNativeInspectBody,
} from './ask-aera-moysklad-native'
import { registerAskMoyskladNativeRoutes } from './ask-aera-moysklad-native-routes'

const AT = new Date('2026-11-09T12:00:00.000Z')
const UUID = '11111111-1111-4111-8111-111111111111'
const RECORD = '22222222-2222-4222-8222-222222222222'
const base = '/workspaces/ws_a/connections/conn_a/moysklad/archive/ask-fields'
const expiresAt = '2026-11-09T12:30:00.000Z'

function setup(
  options: { role?: WorkspaceRole; revokedDuringRead?: boolean; revokedDuringGrant?: boolean } = {},
) {
  const app = new Hono<Env>()
  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json({ code: error.code }, error.status)
    throw error
  })
  app.use('*', async (c, next) => {
    c.set('userId', 'owner_actor')
    await next()
  })
  let role = options.role ?? 'owner'
  const grant = vi.fn(async () => {
    if (options.revokedDuringGrant) role = 'member'
    return {
      workspaceId: 'ws_a',
      connectionId: 'conn_a',
      collection: 'retaildemand',
      purpose: 'first_party_answer',
      fields: ['quantity', 'assortmentId'],
      approvedAt: AT.toISOString(),
      expiresAt,
      archiveApprovedAt: AT.toISOString(),
      revision: 'a1234567-1111-4111-8111-111111111111',
    }
  })
  const grantSummary = vi.fn(async () => ({
    workspaceId: 'ws_a',
    connectionId: 'conn_a',
    collection: 'retaildemand',
    fields: ['quantity'],
    approvedAt: AT.toISOString(),
    expiresAt,
    archiveApprovedAt: AT.toISOString(),
    revision: 'a1234567-1111-4111-8111-111111111111',
    purpose: 'first_party_answer',
  }))
  const result: AskMoyskladNativeRow = {
    connectionId: 'conn_a',
    collection: 'retaildemand',
    documentId: UUID,
    providerId: RECORD,
    storedSeenAt: AT.toISOString(),
    fields: { quantity: 2.5, name: 'REDACT_ME' },
    unavailableFields: [],
    provenance: 'encrypted_moysklad_archive',
    providerPermissionsVerified: false,
    providerSnapshotComplete: false,
    modelDisclosureAllowed: false,
    outputLimitedToFirstPartyOwner: true,
  }
  const inspect = vi.fn(async () => {
    if (options.revokedDuringRead) role = 'member'
    return result
  })
  const revoke = vi.fn(async () => undefined)
  const invalidateRevision = vi.fn(async () => true)
  const store = {
    grant,
    grantSummary,
    inspect,
    revoke,
    invalidateRevision,
  } as unknown as DrizzleAskMoyskladNativeStore
  const owner = async () => {
    if (role !== 'owner') throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    return {
      repo: { workspaceId: 'ws_a' },
      connection: { id: 'conn_a' },
    } as never
  }
  const reauthorize = async () => ({
    repo: { workspaceId: 'ws_a' } as never,
    role,
  })
  registerAskMoyskladNativeRoutes(app, {
    store,
    owner,
    reauthorize,
    now: () => AT,
  })
  const request = (suffix: string, method: string, body?: unknown) =>
    app.request('http://aera.test' + base + suffix, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  return { request, grant, grantSummary, inspect, revoke, invalidateRevision }
}

describe('Ask native MoySklad bounded first-party HTTP contract', () => {
  it('rejects arbitrary provider paths and any unconfirmed or model-purpose grant', () => {
    const good = {
      fields: ['quantity', 'assortmentId'],
      expiresAt,
      confirmation: ASK_MOYSKLAD_NATIVE_CONFIRMATION,
    }
    expect(validMoyskladNativeConsentBody(good)).toBe(true)
    expect(validMoyskladNativeConsentBody({ ...good, confirmation: 'yes' })).toBe(false)
    expect(validMoyskladNativeConsentBody({ ...good, purpose: 'model_disclosure' })).toBe(false)
    expect(validMoyskladNativeConsentBody({ ...good, fields: ['credentials'] })).toBe(false)
    expect(
      validMoyskladNativeInspectBody('retaildemand', {
        fields: ['price'],
        documentId: UUID,
      }),
    ).toBe(true)
    expect(
      validMoyskladNativeInspectBody('product', {
        fields: ['price'],
        documentId: UUID,
      }),
    ).toBe(false)
    expect(
      validMoyskladNativeInspectBody('unknown_provider', {
        fields: ['price'],
      }),
    ).toBe(false)
    expect(
      validMoyskladNativeInspectBody('retaildemand', {
        fields: ['price'],
        endpoint: 'https://evil.test',
      }),
    ).toBe(false)
  })

  it('requires separate owner approval and removes extra fields from stored record response', async () => {
    const t = setup()
    const catalog = await t.request('', 'GET')
    expect(catalog.status).toBe(200)
    const catalogJson = (await catalog.json()) as {
      modelDisclosureAllowed: boolean
      fields: string[]
    }
    expect(catalogJson.modelDisclosureAllowed).toBe(false)
    expect(catalogJson.fields).toContain('assortmentId')
    expect(
      (
        await t.request('/retaildemand/consent', 'POST', {
          fields: ['quantity'],
          expiresAt,
          confirmation: 'accept',
        })
      ).status,
    ).toBe(400)
    expect(t.grant).not.toHaveBeenCalled()
    const consent = await t.request('/retaildemand/consent', 'POST', {
      fields: ['quantity', 'assortmentId'],
      expiresAt,
      confirmation: ASK_MOYSKLAD_NATIVE_CONFIRMATION,
    })
    expect(consent.status).toBe(200)
    expect(JSON.stringify(await consent.json())).not.toMatch(/revision|archiveApprovedAt/)
    const inspection = await t.request('/retaildemand/inspect/' + RECORD, 'POST', {
      fields: ['quantity'],
      documentId: UUID,
    })
    expect(inspection.status).toBe(200)
    const result = (await inspection.json()) as {
      record?: AskMoyskladNativeRow
      modelDisclosureAllowed: boolean
    }
    expect(result.record?.fields).toEqual({ quantity: 2.5 })
    expect(result.modelDisclosureAllowed).toBe(false)
    expect(JSON.stringify(result)).not.toMatch(/REDACT_ME|revision|credentials/)
    expect(t.inspect).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'owner_actor',
        collection: 'retaildemand',
        providerId: RECORD,
        documentId: UUID,
        fields: ['quantity'],
      }),
    )
    const status = await t.request('/retaildemand/consent', 'GET')
    expect(status.status).toBe(200)
    expect(JSON.stringify(await status.json())).not.toMatch(/revision|archiveApprovedAt/)
    const revoke = await t.request('/retaildemand/consent', 'DELETE')
    expect(revoke.status).toBe(200)
    expect(t.revoke).toHaveBeenCalledWith(
      expect.objectContaining({
        revokedBy: 'owner_actor',
        collection: 'retaildemand',
      }),
    )
  })

  it('fails closed on owner downgrade after grant and compensates revision', async () => {
    const t = setup({ revokedDuringGrant: true })
    const response = await t.request('/retaildemand/consent', 'POST', {
      fields: ['quantity', 'assortmentId'],
      expiresAt,
      confirmation: ASK_MOYSKLAD_NATIVE_CONFIRMATION,
    })
    expect(response.status).toBe(403)
    expect(t.invalidateRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'retaildemand',
        revision: 'a1234567-1111-4111-8111-111111111111',
      }),
    )
  })

  it('drops values after actor downgrade during archive decryption', async () => {
    const t = setup({ revokedDuringRead: true })
    const response = await t.request('/retaildemand/inspect/' + RECORD, 'POST', {
      fields: ['quantity'],
      documentId: UUID,
    })
    expect(response.status).toBe(403)
    expect(await response.text()).not.toContain('2.5')
  })

  it('removes even nested extra secrets from a compromised adapter result', () => {
    const row: AskMoyskladNativeRow & { rawPayload?: unknown } = {
      connectionId: 'conn_a',
      collection: 'retaildemand',
      documentId: UUID,
      providerId: RECORD,
      storedSeenAt: AT.toISOString(),
      fields: {
        quantity: 3,
        description: 'PRIVATE_NESTED_SENSITIVE_TEXT',
        name: 'SENSITIVE_CUSTOMER',
      },
      unavailableFields: [],
      provenance: 'encrypted_moysklad_archive',
      providerPermissionsVerified: false,
      providerSnapshotComplete: false,
      modelDisclosureAllowed: false,
      outputLimitedToFirstPartyOwner: true,
      rawPayload: { secret: 'PRIVATE_KEY' },
    }
    const selected = projectMoyskladNativeRow(row, {
      connectionId: 'conn_a',
      collection: 'retaildemand',
      documentId: UUID,
      providerId: RECORD,
      fields: ['quantity'],
    })
    expect(selected.fields).toEqual({ quantity: 3 })
    expect(JSON.stringify(selected)).not.toMatch(/PRIVATE|SENSITIVE|rawPayload|description/)
    expect(() =>
      projectMoyskladNativeRow(
        {
          ...row,
          connectionId: 'foreign',
        },
        {
          connectionId: 'conn_a',
          collection: 'retaildemand',
          documentId: UUID,
          providerId: RECORD,
          fields: ['quantity'],
        },
      ),
    ).toThrow('ASK_NATIVE_MOYSKLAD_PROJECTION_SCOPE_VIOLATION')
  })
})
