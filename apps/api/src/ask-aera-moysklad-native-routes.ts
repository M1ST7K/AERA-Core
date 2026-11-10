import type { Context, Hono } from 'hono'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { WorkspaceRole } from '@aera/domain'
import type { DrizzleAskMoyskladNativeStore } from '@aera/db'
import { HttpError, jsonObject, type Env } from './http'
import {
  askNativeMoyskladPublicFieldCatalog,
  projectMoyskladNativeRow,
  validMoyskladNativeConsentBody,
  validMoyskladNativeInspectBody,
} from './ask-aera-moysklad-native'
import { moyskladCollection } from './moysklad-read'

export type AskMoyskladNativeRouteDeps = {
  store: DrizzleAskMoyskladNativeStore
  owner: (c: Context<Env>) => Promise<{
    repo: WorkspaceRepository
    connection: { id: string }
  }>
  reauthorize: (c: Context<Env>) => Promise<{
    repo: WorkspaceRepository
    role: WorkspaceRole
  }>
  now: () => Date
}

export function registerAskMoyskladNativeRoutes(
  app: Hono<Env>,
  deps: AskMoyskladNativeRouteDeps,
): void {
  const prefix = '/workspaces/:workspaceId/connections/:connectionId/moysklad/archive/ask-fields'

  const scope = (c: Context<Env>) => {
    const collection = c.req.param('collection')
    if (!collection || !moyskladCollection(collection))
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return collection
  }

  const freshOwner = async (c: Context<Env>, workspaceId: string, actorId: string) => {
    const fresh = await deps.reauthorize(c)
    if (
      fresh.repo.workspaceId !== workspaceId ||
      fresh.role !== 'owner' ||
      c.get('userId') !== actorId
    )
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
  }

  app.get(prefix, async (c) => {
    const { repo } = await deps.owner(c)
    const actorId = c.get('userId')
    const catalog = askNativeMoyskladPublicFieldCatalog()
    await freshOwner(c, repo.workspaceId, actorId)
    c.header('Cache-Control', 'no-store, private')
    return c.json({ ...catalog, workspaceId: repo.workspaceId })
  })

  app.post(prefix + '/:collection/consent', async (c) => {
    const { repo, connection } = await deps.owner(c)
    const actorId = c.get('userId')
    const collection = scope(c)
    const body = await jsonObject(c)
    if (!validMoyskladNativeConsentBody(body))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        fields: 'INVALID_OR_CONFIRMATION_REQUIRED',
      })
    const at = deps.now()
    const until = Date.parse(body.expiresAt)
    if (until <= at.getTime() || until - at.getTime() > 30 * 86_400_000)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        expiresAt: 'INVALID',
      })
    await freshOwner(c, repo.workspaceId, actorId)
    let grant: Awaited<ReturnType<typeof deps.store.grant>>
    try {
      grant = await deps.store.grant({
        workspaceId: repo.workspaceId,
        connectionId: connection.id,
        collection,
        fields: body.fields,
        approvedBy: actorId,
        approvedAt: at.toISOString(),
        expiresAt: body.expiresAt,
      })
    } catch (error) {
      if (error instanceof Error && error.message === 'ASK_NATIVE_ARCHIVE_CONSENT_REQUIRED')
        throw new HttpError(403, 'READ_ARCHIVE_CONSENT_REQUIRED', 'errors.forbidden')
      if (error instanceof Error && error.message === 'ASK_NATIVE_OWNER_PERMISSION_DENIED')
        throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      throw error
    }
    try {
      await freshOwner(c, repo.workspaceId, actorId)
    } catch (error) {
      await deps.store.invalidateRevision({
        workspaceId: repo.workspaceId,
        connectionId: connection.id,
        collection,
        revision: grant.revision,
        at: deps.now().toISOString(),
      })
      throw error
    }
    // No grant revision, archive key, token, or raw data in HTTP response.
    c.header('Cache-Control', 'no-store, private')
    return c.json({
      state: 'consented',
      connectionId: connection.id,
      collection,
      fields: [...grant.fields],
      purpose: 'first_party_answer' as const,
      expiresAt: grant.expiresAt,
      modelDisclosureAllowed: false as const,
      providerPermissionsVerified: false as const,
    })
  })

  app.get(prefix + '/:collection/consent', async (c) => {
    const { repo, connection } = await deps.owner(c)
    const actorId = c.get('userId')
    const collection = scope(c)
    const grant = await deps.store.grantSummary({
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
      collection,
      at: deps.now().toISOString(),
    })
    await freshOwner(c, repo.workspaceId, actorId)
    c.header('Cache-Control', 'no-store, private')
    return c.json({
      state: grant ? 'consented' : 'not_consented',
      grant: grant
        ? {
            connectionId: connection.id,
            collection,
            fields: [...grant.fields],
            purpose: 'first_party_answer',
            expiresAt: grant.expiresAt,
          }
        : null,
      modelDisclosureAllowed: false as const,
    })
  })

  app.delete(prefix + '/:collection/consent', async (c) => {
    const { repo, connection } = await deps.owner(c)
    const actorId = c.get('userId')
    const collection = scope(c)
    await freshOwner(c, repo.workspaceId, actorId)
    try {
      await deps.store.revoke({
        workspaceId: repo.workspaceId,
        connectionId: connection.id,
        collection,
        revokedBy: actorId,
        at: deps.now().toISOString(),
      })
    } catch (error) {
      if (error instanceof Error && error.message === 'ASK_NATIVE_OWNER_PERMISSION_DENIED')
        throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
      throw error
    }
    c.header('Cache-Control', 'no-store, private')
    return c.json({ state: 'revoked', modelDisclosureAllowed: false })
  })

  app.post(prefix + '/:collection/inspect/:providerId', async (c) => {
    const { repo, connection } = await deps.owner(c)
    const actorId = c.get('userId')
    const collection = scope(c)
    const providerId = c.req.param('providerId')
    const body = await jsonObject(c)
    if (
      !providerId ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(providerId) ||
      !validMoyskladNativeInspectBody(collection, body)
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        record: 'INVALID',
      })
    const row = await deps.store.inspect({
      workspaceId: repo.workspaceId,
      connectionId: connection.id,
      collection,
      providerId,
      actorId,
      fields: body.fields,
      ...(body.documentId ? { documentId: body.documentId } : {}),
      at: deps.now().toISOString(),
    })
    await freshOwner(c, repo.workspaceId, actorId)
    c.header('Cache-Control', 'no-store, private')
    return c.json({
      state: row ? 'stored_unverified' : 'unavailable',
      reason: row
        ? 'FIRST_PARTY_ARCHIVE_FIELDS_NOT_PROVIDER_VERIFIED'
        : 'CONSENT_OR_ARCHIVED_RECORD_UNAVAILABLE',
      ...(row
        ? {
            record: projectMoyskladNativeRow(row, {
              connectionId: connection.id,
              collection,
              providerId,
              fields: body.fields,
              ...(body.documentId ? { documentId: body.documentId } : {}),
            }),
          }
        : {}),
      modelDisclosureAllowed: false as const,
    })
  })
}
