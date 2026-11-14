import { describe, expect, it } from 'vitest'

import { AutomationLockGate } from './automation-repository'

const tick = () => new Promise((resolve) => setTimeout(resolve, 1))

describe('AutomationLockGate', () => {
  it('runs one section per workspace at a time, in arrival order', async () => {
    const gate = new AutomationLockGate(4)
    const order: string[] = []
    let inside = 0
    let most = 0
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        gate.run('ws_a', async () => {
          inside += 1
          most = Math.max(most, inside)
          await tick()
          order.push(String(index))
          inside -= 1
        }),
      ),
    )
    expect(most).toBe(1)
    expect(order).toEqual(Array.from({ length: 20 }, (_, index) => String(index)))
    expect(gate.busy('ws_a')).toBe(false)
  })

  it('holds at most `limit` sections across workspaces, so the pool keeps free connections', async () => {
    const gate = new AutomationLockGate(3)
    let inside = 0
    let most = 0
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        gate.run(`ws_${index}`, async () => {
          inside += 1
          most = Math.max(most, inside)
          await tick()
          inside -= 1
        }),
      ),
    )
    expect(most).toBe(3)
  })

  it('a failing section releases its slot and the next one runs', async () => {
    const gate = new AutomationLockGate(1)
    const failed = gate.run('ws_a', async () => {
      throw new Error('boom')
    })
    const next = gate.run('ws_a', async () => 'ok')
    await expect(failed).rejects.toThrow('boom')
    await expect(next).resolves.toBe('ok')
    expect(gate.busy('ws_a')).toBe(false)
  })
})
