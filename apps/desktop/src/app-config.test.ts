import { describe, expect, it } from 'vitest'
import {
  compareDesktopVersions,
  desktopCompatibility,
  parseAppConfig,
} from './app-config'

const config = (patch = {}) => ({
  minimumDesktopVersion: '1.2.0',
  latestDesktopVersion: '1.4.0',
  maintenance: false,
  ...patch,
})

describe('Desktop app config policy', () => {
  it('compares semantic versions numerically rather than lexically', () => {
    expect(compareDesktopVersions('1.10.0', '1.9.9')).toBe(1)
    expect(compareDesktopVersions('2.0.0', '2.0.0')).toBe(0)
    expect(compareDesktopVersions('0.9.9', '1.0.0')).toBe(-1)
  })

  it('blocks clients below the minimum version', () => {
    expect(desktopCompatibility(config(), '1.1.9')).toBe('update_required')
  })

  it('allows a supported old version but marks the latest update available', () => {
    expect(desktopCompatibility(config(), '1.2.0')).toBe('update_available')
    expect(desktopCompatibility(config(), '1.3.9')).toBe('update_available')
  })

  it('allows the latest or newer compatible release', () => {
    expect(desktopCompatibility(config(), '1.4.0')).toBe('ok')
    expect(desktopCompatibility(config(), '1.5.0')).toBe('ok')
  })

  it('maintenance overrides an otherwise compatible version', () => {
    expect(desktopCompatibility(config({ maintenance: true }), '1.4.0')).toBe('maintenance')
  })

  it('rejects malformed or contradictory server policy', () => {
    expect(() => parseAppConfig(null, '1.2.0')).toThrow(/Invalid app config/)
    expect(() => parseAppConfig(config({ minimumDesktopVersion: 'v1.2.0' }), '1.2.0')).toThrow(
      /Invalid Desktop version/,
    )
    expect(() =>
      parseAppConfig(
        config({ minimumDesktopVersion: '2.0.0', latestDesktopVersion: '1.9.9' }),
        '2.0.0',
      ),
    ).toThrow(/Invalid Desktop version policy/)
  })

  it('rejects an invalid installed release version even during maintenance', () => {
    expect(() => desktopCompatibility(config({ maintenance: true }), 'dev-build')).toThrow(
      /Invalid Desktop version/,
    )
  })
})
