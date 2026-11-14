import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

describe('call standard API', () => {
  let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
  let owner: string
  const base = `/v1/workspaces/${DEMO_WORKSPACE_ID}/call-script`
  beforeAll(async () => {
    ctx = await bootstrapDemoApi()
    const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    owner = ((await res.json()) as AuthSessionDto).accessToken
  })
  const call = (method: string, path: string, body?: unknown) =>
    ctx.app.request(path, {
      method,
      headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

  it('previews, saves an uploaded script as a checklist and lets the owner edit items', async () => {
    const text = '1. Поздороваться\n2. Назвать цену\n3. Клиент: согласиться на встречу'
    const preview = (await (await call('POST', `${base}/parse`, { text })).json()) as {
      items: { text: string }[]
    }
    expect(preview.items.map((i) => i.text)).toEqual([
      'Поздороваться',
      'Назвать цену',
      'согласиться на встречу',
    ])
    expect(((await (await call('GET', base)).json()) as { script: unknown }).script).toBeNull()
    const file = Buffer.from(text, 'utf8').toString('base64')
    const saved = await call('PUT', base, { file, format: 'txt', title: 'Входящий звонок' })
    expect(saved.status).toBe(200)
    const script = ((await saved.json()) as { script: { items: { id: string }[]; source: string } })
      .script
    expect(script.source).toBe('upload')
    const edited = await call('PUT', base, {
      items: [
        { id: script.items[0]!.id, text: 'Поздороваться и представиться', speaker: 'manager' },
      ],
    })
    expect(edited.status).toBe(200)
    const got = (await (await call('GET', base)).json()) as {
      script: { items: { text: string }[]; source: string }
    }
    expect(got.script).toMatchObject({
      source: 'manual',
      items: [{ text: 'Поздороваться и представиться' }],
    })
  })
})
