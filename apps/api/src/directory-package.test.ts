import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const file = (name: string) =>
  fileURLToPath(new URL(`../../../distribution/chatgpt/${name}`, import.meta.url))

describe('OpenAI directory package (pre-submission)', () => {
  it('keeps the portable package self-contained and credentials out of its manifests', () => {
    const manifest = JSON.parse(readFileSync(file('plugin.json'), 'utf8'))
    const server = JSON.parse(readFileSync(file('mcp.json'), 'utf8'))
    expect(manifest.$schema).toContain('plugin.schema.json')
    expect(manifest.name).toBe('aera-analytics')
    expect(manifest.extensions['com.openai'].interface.shortDescription.length).toBeLessThanOrEqual(
      30,
    )
    expect(server.mcpServers.aera.url).toBe('https://api.aera-platform.ru/v1/mcp')
    expect(server.mcpServers.aera.extensions['com.openai'].auth.client.mode).toBe('dcr')
    expect(Object.keys(server.mcpServers)).toEqual(['aera'])
    expect(JSON.stringify(server)).not.toMatch(/clientSecret|access_token|aera_live_|Authorization/)
    const presentation = manifest.extensions['com.openai'].interface
    for (const prop of ['websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL'])
      expect(presentation[prop]).toMatch(/^https:\/\//)
    expect(existsSync(file(presentation.logo.replace(/^\.\//, '')))).toBe(true)
    expect(existsSync(file(presentation.composerIcon.replace(/^\.\//, '')))).toBe(true)
    expect(
      existsSync(file(manifest.extensions['com.openai'].onboardingSkill.replace(/^\.\//, ''))),
    ).toBe(true)
    expect(manifest.extensions['com.openai'].review.test_cases.positive).toHaveLength(5)
    expect(manifest.extensions['com.openai'].review.test_cases.negative).toHaveLength(3)
    expect(manifest.extensions['com.openai'].review.demo_recording_url).toBeUndefined()
  })
})
