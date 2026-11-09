import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { ProfileDirectory } from './team'
import {
  PlatformRuleError,
  botStepWrites,
  parseBotSteps,
  parseDatasetSource,
  platformPermissionsForRole,
  previewBot,
  type PlatformPermission,
  type PropertyType,
  type WorkspaceRole,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { METRIC_KEYS } from '@aera/metrics'
import { analyzeWorkspace } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, stringField, type Env } from './http'
import { parsePeriods } from './period'
import { assertPublicKeyPem, verifySignedAssertion } from './sso-assertion'

const PROPERTY_TYPES = new Set(['string', 'number', 'boolean', 'time'])

function ruleToHttp(error: unknown): never {
  if (error instanceof PlatformRuleError) {
    const status = error.code.endsWith('NOT_FOUND')
      ? 404
      : error.code === 'CONFIRMATION_REQUIRED' || error.code === 'BOT_RUNTIME_UNAVAILABLE'
        ? 409
        : 400
    throw new HttpError(status, error.code, 'errors.validation', { code: error.code })
  }
  throw error
}

function csvCell(value: string | number | boolean | null): string {
  if (value === null) return ''
  const text = String(value)
  if (/[",\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`
  return text
}

export function registerPlatformRoutes(
  app: Hono<Env>,
  deps: {
    auth: AuthService
    store: TenantStore
    profiles: ProfileDirectory
    now: () => Date
  },
): void {
  const requireUser = async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    return userId
  }

  const authorize = async (c: Context<Env>, permission: PlatformPermission) => {
    const userId = await requireUser(c)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active') {
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    }
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active') {
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    }
    const granted = new Set<string>([
      ...platformPermissionsForRole(membership.role as WorkspaceRole),
      ...(await repo.platformGrantsFor(userId)),
    ])
    if (!granted.has(permission)) {
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
        requiredPermission: permission,
      })
    }
    return { repo, userId, role: membership.role as WorkspaceRole }
  }

  app.get('/public/content/:slug', async (c) => {
    const page = await deps.store.findPublishedContent(c.req.param('slug'))
    if (!page) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return c.json(page)
  })

  app.get('/workspaces/:workspaceId/custom-objects', async (c) => {
    const { repo } = await authorize(c, 'platform.objects.read')
    return c.json({ definitions: await repo.listCustomDefinitions() })
  })

  app.post('/workspaces/:workspaceId/custom-objects', async (c) => {
    const { repo, userId } = await authorize(c, 'platform.objects.manage')
    const body = await jsonObject(c)
    try {
      const definition = await repo.createCustomDefinition({
        id: `cod_${randomUUID()}`,
        apiName: stringField(body, 'apiName', { max: 41 }) ?? '',
        label: stringField(body, 'label', { max: 120 }) ?? '',
        at: deps.now().toISOString(),
        actorId: userId,
      })
      return c.json(definition, 201)
    } catch (error) {
      ruleToHttp(error)
    }
  })

  app.post('/workspaces/:workspaceId/custom-objects/:definitionId/properties', async (c) => {
    const { repo, userId } = await authorize(c, 'platform.objects.manage')
    const body = await jsonObject(c)
    const valueType = stringField(body, 'valueType', { max: 16 }) ?? ''
    if (!PROPERTY_TYPES.has(valueType))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    try {
      const property = await repo.addCustomProperty({
        id: `cop_${randomUUID()}`,
        definitionId: c.req.param('definitionId'),
        key: stringField(body, 'key', { max: 41 }) ?? '',
        label: stringField(body, 'label', { max: 120 }) ?? '',
        valueType: valueType as PropertyType,
        required: body['required'] === true,
        at: deps.now().toISOString(),
        actorId: userId,
      })
      return c.json(property, 201)
    } catch (error) {
      ruleToHttp(error)
    }
  })

  app.get('/workspaces/:workspaceId/custom-objects/:definitionId/records', async (c) => {
    const { repo } = await authorize(c, 'platform.objects.read')
    const limit = Number(c.req.query('limit') ?? '50')
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    }
    try {
      const page = await repo.listCustomRecords({
        definitionId: c.req.param('definitionId'),
        limit,
        cursor: c.req.query('cursor') ?? null,
        filterProperty: c.req.query('property') ?? null,
        filterEquals: c.req.query('equals') ?? null,
      })
      return c.json(page)
    } catch (error) {
      ruleToHttp(error)
    }
  })

  app.post('/workspaces/:workspaceId/custom-objects/:definitionId/records', async (c) => {
    const { repo, userId } = await authorize(c, 'platform.objects.manage')
    const body = await jsonObject(c)
    const values = body['values']
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    }
    try {
      const record = await repo.createCustomRecord({
        id: `cor_${randomUUID()}`,
        definitionId: c.req.param('definitionId'),
        values: values as Record<string, unknown>,
        at: deps.now().toISOString(),
        actorId: userId,
      })
      return c.json(record, 201)
    } catch (error) {
      ruleToHttp(error)
    }
  })

  app.post('/workspaces/:workspaceId/custom-objects/associations', async (c) => {
    const { repo, userId } = await authorize(c, 'platform.objects.manage')
    const body = await jsonObject(c)
    try {
      const association = await repo.associateCustomRecords({
        id: `coa_${randomUUID()}`,
        fromRecordId: stringField(body, 'fromRecordId', { max: 80 }) ?? '',
        toRecordId: stringField(body, 'toRecordId', { max: 80 }) ?? '',
        kind: stringField(body, 'kind', { max: 32 }) ?? '',
        at: deps.now().toISOString(),
        actorId: userId,
      })
      return c.json(association, 201)
    } catch (error) {
      ruleToHttp(error)
    }
  })

  app.get('/workspaces/:workspaceId/permission-sets', async (c) => {
    const { repo } = await authorize(c, 'platform.objects.read')
    return c.json({ sets: await repo.listPermissionSets() })
  })

  // Sets grant platform permissions on top of the role. Only the owner writes them: an admin
  // could otherwise hand itself the owner-only ones (SSO, automation execution).
  const ownerOnly = (role: WorkspaceRole) => {
    if (role !== 'owner')
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
        requiredPermission: 'access.manage',
      })
  }

  app.post('/workspaces/:workspaceId/permission-sets', async (c) => {
    const { repo, userId, role } = await authorize(c, 'platform.objects.manage')
    ownerOnly(role)
    const body = await jsonObject(c)
    const permissions = body['permissions']
    if (!Array.isArray(permissions) || permissions.some((item) => typeof item !== 'string')) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    }
    try {
      const set = await repo.createPermissionSet({
        id: `pset_${randomUUID()}`,
        name: stringField(body, 'name', { max: 120 }) ?? '',
        permissions,
        at: deps.now().toISOString(),
        actorId: userId,
      })
      return c.json(set, 201)
    } catch (error) {
      ruleToHttp(error)
    }
  })

  app.post('/workspaces/:workspaceId/permission-sets/:setId/members', async (c) => {
    const { repo, userId, role } = await authorize(c, 'platform.objects.manage')
    ownerOnly(role)
    const body = await jsonObject(c)
    try {
      await repo.assignPermissionSet({
        setId: c.req.param('setId'),
        userId: stringField(body, 'userId', { max: 80 }) ?? '',
        at: deps.now().toISOString(),
        actorId: userId,
      })
      return c.json({ assigned: true })
    } catch (error) {
      ruleToHttp(error)
    }
  })

  app.get('/workspaces/:workspaceId/datasets', async (c) => {
    const { repo } = await authorize(c, 'platform.datasets.read')
    return c.json({ datasets: await repo.listDatasets(), metricKeys: METRIC_KEYS })
  })

  app.post('/workspaces/:workspaceId/datasets', async (c) => {
    const { repo, userId } = await authorize(c, 'platform.datasets.manage')
    const body = await jsonObject(c)
    try {
      const source = parseDatasetSource(body, METRIC_KEYS)
      const dataset = await repo.saveDataset({
        id: `dst_${randomUUID()}`,
        name: stringField(body, 'name', { max: 120 }) ?? '',
        source,
        at: deps.now().toISOString(),
        actorId: userId,
      })
      return c.json(dataset, 201)
    } catch (error) {
      ruleToHttp(error)
    }
  })

  app.get('/workspaces/:workspaceId/datasets/:datasetId/rows', async (c) => {
    const { repo } = await authorize(c, 'platform.datasets.read')
    const dataset = await repo.getDataset(c.req.param('datasetId'))
    if (!dataset) throw new HttpError(404, 'DATASET_NOT_FOUND', 'errors.notFound')
    if (dataset.source.kind === 'metrics') {
      const workspace = await repo.getWorkspace()
      const periods = parsePeriods({ days: '30' }, deps.now(), workspace.entitlements.historyDays)
      const analysis = await analyzeWorkspace(repo, { ...periods, now: deps.now() })
      const rows = dataset.source.keys.map((key) => {
        const metric = analysis.current.metrics[key as keyof typeof analysis.current.metrics]
        return {
          key,
          value: metric?.value ?? null,
          availability: metric?.availability ?? 'unavailable',
          trust: metric?.trust ?? 'UNAVAILABLE',
          freshnessSeconds: metric?.dataFreshnessSeconds ?? null,
        }
      })
      const stamps = rows
        .map(
          (row) =>
            analysis.current.metrics[row.key as keyof typeof analysis.current.metrics]
              ?.calculatedAt,
        )
        .filter((stamp): stamp is string => typeof stamp === 'string')
      return c.json({
        datasetId: dataset.id,
        source: dataset.source,
        joined: false,
        freshnessAt:
          stamps.length === rows.length && stamps.length > 0 ? stamps.slice().sort()[0] : null,
        rows,
      })
    }
    const page = await repo.listCustomRecords({
      definitionId: dataset.source.definitionId,
      limit: 100,
      cursor: null,
      filterProperty: null,
      filterEquals: null,
    })
    const freshnessAt = page.records.reduce<string | null>((latest, record) => {
      if (latest === null || record.updatedAt > latest) return record.updatedAt
      return latest
    }, null)
    return c.json({
      datasetId: dataset.id,
      source: dataset.source,
      joined: false,
      freshnessAt: page.records.length === 0 ? null : freshnessAt,
      rows: page.records,
    })
  })

  app.post('/workspaces/:workspaceId/datasets/:datasetId/exports', async (c) => {
    const { repo, userId } = await authorize(c, 'platform.datasets.export')
    const dataset = await repo.getDataset(c.req.param('datasetId'))
    if (!dataset) throw new HttpError(404, 'DATASET_NOT_FOUND', 'errors.notFound')
    const rowsResponse = await app.request(
      `/v1/workspaces/${repo.workspaceId}/datasets/${dataset.id}/rows`,
      { headers: { authorization: c.req.header('authorization') ?? '' } },
    )
    const payload = (await rowsResponse.json()) as {
      freshnessAt: string | null
      rows: Array<Record<string, unknown>>
      source: { kind: string; keys?: string[] }
    }
    const lines = ['key,value,availability,freshness_seconds']
    if (payload.source.kind === 'metrics') {
      for (const row of payload.rows) {
        lines.push(
          [
            csvCell(row['key'] as string),
            csvCell((row['value'] as string | number | null) ?? null),
            csvCell(row['availability'] as string),
            csvCell((row['freshnessSeconds'] as number | null) ?? null),
          ].join(','),
        )
      }
    } else {
      lines[0] = 'id,updated_at'
      const keys = new Set<string>()
      for (const row of payload.rows) {
        const values = row['values'] as Record<string, string | number | boolean | null>
        for (const key of Object.keys(values)) keys.add(key)
      }
      const columns = [...keys]
      lines[0] = ['id', 'updated_at', ...columns].join(',')
      for (const row of payload.rows) {
        const values = row['values'] as Record<string, string | number | boolean | null>
        lines.push(
          [
            csvCell(row['id'] as string),
            csvCell(row['updatedAt'] as string),
            ...columns.map((key) => csvCell(values[key] ?? null)),
          ].join(','),
        )
      }
    }
    const file = await repo.putDatasetExport({
      id: `exp_${randomUUID()}`,
      datasetId: dataset.id,
      body: `${lines.join('\n')}\n`,
      freshnessAt: payload.freshnessAt,
      at: deps.now().toISOString(),
      actorId: userId,
    })
    return c.json({ id: file.id, datasetId: file.datasetId, freshnessAt: file.freshnessAt }, 201)
  })

  app.get('/workspaces/:workspaceId/dataset-exports/:exportId', async (c) => {
    const { repo } = await authorize(c, 'platform.datasets.export')
    const file = await repo.getDatasetExport(c.req.param('exportId'))
    if (!file) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return c.body(file.body, 200, { 'content-type': 'text/csv; charset=utf-8' })
  })

  app.get('/workspaces/:workspaceId/extensions', async (c) => {
    const { repo } = await authorize(c, 'platform.extensions.manage')
    return c.json({ extensions: await repo.listExtensions() })
  })

  app.post('/workspaces/:workspaceId/extensions', async (c) => {
    const { repo, userId } = await authorize(c, 'platform.extensions.manage')
    const body = await jsonObject(c)
    const config = body['config']
    if (
      config !== undefined &&
      (typeof config !== 'object' || config === null || Array.isArray(config))
    ) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    }
    try {
      const extension = await repo.installExtension({
        id: `ext_${randomUUID()}`,
        key: stringField(body, 'key', { max: 40 }) ?? '',
        config: (config as Record<string, string> | undefined) ?? {},
        at: deps.now().toISOString(),
        actorId: userId,
      })
      return c.json(extension, 201)
    } catch (error) {
      ruleToHttp(error)
    }
  })

  app.post('/workspaces/:workspaceId/extensions/:extensionId/revoke', async (c) => {
    const { repo, userId } = await authorize(c, 'platform.extensions.manage')
    const body = await jsonObject(c)
    try {
      const extension = await repo.revokeExtension({
        id: c.req.param('extensionId'),
        confirm: body['confirm'] === true,
        at: deps.now().toISOString(),
        actorId: userId,
      })
      return c.json(extension)
    } catch (error) {
      ruleToHttp(error)
    }
  })

  app.get('/workspaces/:workspaceId/sso', async (c) => {
    const { repo, userId } = await authorize(c, 'platform.sso.manage')
    const config = await repo.getIdpConfig()
    const profile = await deps.profiles.getUser(userId)
    const assertion = profile?.email ? await repo.latestAssertionFor(profile.email) : null
    const completed = Boolean(assertion?.consumedAt)
    return c.json({
      configured: Boolean(config),
      completed,
      subject: completed ? (assertion?.subject ?? null) : null,
    })
  })

  app.put('/workspaces/:workspaceId/sso', async (c) => {
    const { repo, userId } = await authorize(c, 'platform.sso.manage')
    const body = await jsonObject(c)
    const publicKeyPem = stringField(body, 'publicKeyPem', { max: 4000 }) ?? ''
    try {
      assertPublicKeyPem(publicKeyPem)
    } catch {
      throw new HttpError(400, 'SSO_KEY_INVALID', 'errors.validation')
    }
    try {
      const config = await repo.saveIdpConfig({
        id: `idp_${randomUUID()}`,
        issuer: stringField(body, 'issuer', { max: 120 }) ?? '',
        audience: stringField(body, 'audience', { max: 120 }) ?? '',
        publicKeyPem,
        at: deps.now().toISOString(),
        actorId: userId,
      })
      return c.json({
        id: config.id,
        issuer: config.issuer,
        audience: config.audience,
        completed: false,
      })
    } catch (error) {
      ruleToHttp(error)
    }
  })

  app.post('/workspaces/:workspaceId/sso/assertions', async (c) => {
    const { repo, userId } = await authorize(c, 'platform.sso.manage')
    const body = await jsonObject(c)
    const compact = stringField(body, 'compact', { max: 8000 }) ?? ''
    const config = await repo.getIdpConfig()
    if (!config) throw new HttpError(409, 'SSO_NOT_CONFIGURED', 'errors.validation')
    const verified = verifySignedAssertion(config.publicKeyPem, compact, deps.now(), {
      issuer: config.issuer,
      audience: config.audience,
    })
    if (!verified) throw new HttpError(400, 'SSO_ASSERTION_UNVERIFIED', 'errors.validation')
    try {
      const assertion = await repo.insertVerifiedAssertion({
        id: `sso_${randomUUID()}`,
        assertionId: verified.assertionId,
        subject: verified.subject,
        verifiedAt: deps.now().toISOString(),
        expiresAt: verified.expiresAt,
        actorId: userId,
      })
      return c.json({ id: assertion.id, verified: true, completed: false }, 201)
    } catch (error) {
      ruleToHttp(error)
    }
  })

  app.post('/workspaces/:workspaceId/sso/complete', async (c) => {
    const userId = await requireUser(c)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    const repo = await deps.store.forWorkspace(workspaceId)
    // SSO completion is an authentication route, not a platform permission route;
    // it still MUST enforce the same active-workspace invariant as authorize().
    // Check before reading/consuming an assertion or minting a session.
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    const body = await jsonObject(c)
    const assertion = await repo.getAssertion(stringField(body, 'assertionId', { max: 80 }) ?? '')
    const profile = await deps.profiles.getUser(userId)
    const now = deps.now().toISOString()
    if (
      !assertion ||
      !profile?.email ||
      assertion.subject !== profile.email ||
      assertion.consumedAt
    ) {
      throw new HttpError(401, 'SSO_NOT_COMPLETED', 'errors.forbidden')
    }
    if (Date.parse(assertion.expiresAt) <= Date.parse(now)) {
      throw new HttpError(401, 'SSO_NOT_COMPLETED', 'errors.forbidden')
    }
    const consumed = await repo.consumeAssertion(assertion.id, now, userId)
    if (!consumed) throw new HttpError(401, 'SSO_NOT_COMPLETED', 'errors.forbidden')
    const session = await deps.auth.issueSession(userId, 'website')
    return c.json({
      completed: true,
      accessToken: session.accessToken,
      accessExpiresAt: session.accessExpiresAt,
      refreshToken: session.refreshToken,
      refreshExpiresAt: session.refreshExpiresAt,
    })
  })

  app.get('/workspaces/:workspaceId/automations', async (c) => {
    const { repo } = await authorize(c, 'platform.automation.read')
    return c.json({ bots: await repo.listBots() })
  })

  app.post('/workspaces/:workspaceId/automations', async (c) => {
    const { repo, userId } = await authorize(c, 'platform.automation.manage')
    const body = await jsonObject(c)
    try {
      const bot = await repo.saveBot({
        id: `bot_${randomUUID()}`,
        name: stringField(body, 'name', { max: 120 }) ?? '',
        steps: parseBotSteps(body['steps']),
        at: deps.now().toISOString(),
        actorId: userId,
      })
      return c.json(bot, 201)
    } catch (error) {
      ruleToHttp(error)
    }
  })

  app.post('/workspaces/:workspaceId/automations/:botId/preview', async (c) => {
    const { repo } = await authorize(c, 'platform.automation.read')
    const beforeAudit = (await repo.listAudit()).length
    const beforeOutbox = await repo.listAutomationOutbox(c.req.param('botId'))
    const bot = await repo.getBot(c.req.param('botId'))
    if (!bot) throw new HttpError(404, 'BOT_NOT_FOUND', 'errors.notFound')
    const preview = previewBot(bot.steps)
    if (
      preview.some((step) => step.writes) ||
      (bot.steps.some(botStepWrites) && preview.some((step) => step.writes))
    ) {
      throw new HttpError(500, 'INTERNAL', 'errors.internal')
    }
    const afterAudit = (await repo.listAudit()).length
    const afterOutbox = await repo.listAutomationOutbox(c.req.param('botId'))
    if (afterAudit !== beforeAudit || afterOutbox.length !== beforeOutbox.length) {
      throw new HttpError(500, 'INTERNAL', 'errors.internal')
    }
    return c.json({ botId: bot.id, writes: false, steps: preview })
  })

  app.post('/workspaces/:workspaceId/automations/:botId/execute', async (c) => {
    const body = await jsonObject(c)
    const probe = await authorize(c, 'platform.automation.read')
    const bot = await probe.repo.getBot(c.req.param('botId'))
    if (!bot) throw new HttpError(404, 'BOT_NOT_FOUND', 'errors.notFound')
    const mutating = bot.steps.some(botStepWrites)
    if (mutating && body['confirm'] !== true) {
      throw new HttpError(409, 'CONFIRMATION_REQUIRED', 'errors.validation', {
        requiredPermission: 'platform.automation.execute',
      })
    }
    const { repo, userId } = mutating ? await authorize(c, 'platform.automation.execute') : probe
    if (!mutating && body['confirm'] !== true) {
      throw new HttpError(409, 'CONFIRMATION_REQUIRED', 'errors.validation')
    }
    try {
      await repo.recordAutomationExecution({
        id: `run_${randomUUID()}`,
        botId: bot.id,
        at: deps.now().toISOString(),
        actorId: userId,
      })
    } catch (error) {
      ruleToHttp(error)
    }
    return c.json({ botId: bot.id, delivered: false, recorded: true })
  })

  app.get('/workspaces/:workspaceId/content', async (c) => {
    const { repo } = await authorize(c, 'platform.content.read')
    return c.json({ entries: await repo.listContent() })
  })

  app.post('/workspaces/:workspaceId/content', async (c) => {
    const { repo, userId } = await authorize(c, 'platform.content.publish')
    const body = await jsonObject(c)
    const kind = stringField(body, 'kind', { max: 8 })
    if (kind !== 'page' && kind !== 'post')
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const seoTitle = stringField(body, 'seoTitle', { max: 120, optional: true })
    const seoDescription = stringField(body, 'seoDescription', { max: 300, optional: true })
    try {
      const entry = await repo.saveContent({
        id: `cnt_${randomUUID()}`,
        kind,
        slug: stringField(body, 'slug', { max: 80 }) ?? '',
        title: stringField(body, 'title', { max: 120 }) ?? '',
        body: stringField(body, 'body', { max: 8000 }) ?? '',
        seoTitle: seoTitle ?? null,
        seoDescription: seoDescription ?? null,
        at: deps.now().toISOString(),
        actorId: userId,
      })
      return c.json(entry, 201)
    } catch (error) {
      ruleToHttp(error)
    }
  })

  app.post('/workspaces/:workspaceId/content/:contentId/publish', async (c) => {
    const { repo, userId } = await authorize(c, 'platform.content.publish')
    try {
      const entry = await repo.publishContent({
        id: c.req.param('contentId'),
        at: deps.now().toISOString(),
        actorId: userId,
      })
      return c.json(entry)
    } catch (error) {
      ruleToHttp(error)
    }
  })
}
