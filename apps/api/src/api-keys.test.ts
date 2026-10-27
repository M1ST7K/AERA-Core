import { describe, expect, it } from 'vitest'
import { MemoryWorkspaceApiKeyStore } from '@aera/db'
import { WorkspaceApiKeyService } from './api-keys'

describe('WorkspaceApiKeyService', () => {
  it('returns the secret once while persistence/listing never expose it', async () => {
    const store = new MemoryWorkspaceApiKeyStore()
    const service = new WorkspaceApiKeyService(store, () => new Date('2026-10-27T18:00:00.000Z'))
    const created = await service.create({
      workspaceId: 'w1',
      name: 'MCP',
      scopes: ['metrics.read', 'funnel.read'],
      createdBy: 'u1',
    })
    expect(created.secret).toMatch(/^aera_live_/)
    expect(JSON.stringify(await service.list('w1'))).not.toContain(created.secret)
    expect(await service.authenticate(created.secret, 'metrics.read')).toMatchObject({
      id: created.id,
      workspaceId: 'w1',
    })
    expect(await service.authenticate(created.secret, 'ask.read')).toBeNull()
  })

  it('revokes immediately and remains tenant scoped', async () => {
    const store = new MemoryWorkspaceApiKeyStore()
    const service = new WorkspaceApiKeyService(store)
    const created = await service.create({
      workspaceId: 'w1',
      name: 'reader',
      scopes: ['signals.read'],
      createdBy: 'u1',
    })
    expect(await service.revoke('other', created.id)).toBe(false)
    expect(await service.revoke('w1', created.id)).toBe(true)
    expect(await service.authenticate(created.secret, 'signals.read')).toBeNull()
  })
})
