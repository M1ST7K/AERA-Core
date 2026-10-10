import type { AppConfigDto } from '@aera/contracts/app-config'

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export const DEFAULT_APP_CONFIG: AppConfigDto = {
  minimumDesktopVersion: '0.1.0',
  latestDesktopVersion: '0.1.0',
  maintenance: false,
}

function parseVersion(value: string, name: string): [number, number, number] {
  const match = VERSION.exec(value)
  if (!match) throw new Error(`${name} must be a strict MAJOR.MINOR.PATCH version`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compare(left: [number, number, number], right: [number, number, number]): number {
  for (let index = 0; index < 3; index += 1) {
    if (left[index]! < right[index]!) return -1
    if (left[index]! > right[index]!) return 1
  }
  return 0
}

function maintenance(value: string | undefined): boolean {
  if (value === undefined || value.trim() === '') return false
  if (value === 'true' || value === '1') return true
  if (value === 'false' || value === '0') return false
  throw new Error('AERA_MAINTENANCE must be true/false or 1/0')
}

export function appConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): AppConfigDto {
  const minimumDesktopVersion =
    env['AERA_DESKTOP_MIN_VERSION']?.trim() || DEFAULT_APP_CONFIG.minimumDesktopVersion
  const latestDesktopVersion =
    env['AERA_DESKTOP_LATEST_VERSION']?.trim() || DEFAULT_APP_CONFIG.latestDesktopVersion
  const minimum = parseVersion(minimumDesktopVersion, 'AERA_DESKTOP_MIN_VERSION')
  const latest = parseVersion(latestDesktopVersion, 'AERA_DESKTOP_LATEST_VERSION')
  if (compare(minimum, latest) > 0) {
    throw new Error('AERA_DESKTOP_MIN_VERSION must not exceed AERA_DESKTOP_LATEST_VERSION')
  }
  return {
    minimumDesktopVersion,
    latestDesktopVersion,
    maintenance: maintenance(env['AERA_MAINTENANCE']),
  }
}
