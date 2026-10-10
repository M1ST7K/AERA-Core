import type { AppConfigDto } from '@aera/contracts/app-config'

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export const CURRENT_DESKTOP_VERSION = import.meta.env.VITE_AERA_VERSION ?? '0.1.0'

export type DesktopCompatibility =
  | 'ok'
  | 'update_available'
  | 'update_required'
  | 'maintenance'

type Version = readonly [number, number, number]

function parseVersion(value: string): Version {
  const match = VERSION.exec(value)
  if (!match) throw new Error(`Invalid Desktop version: ${value}`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function compareDesktopVersions(left: string, right: string): number {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (let index = 0; index < 3; index += 1) {
    if (a[index]! < b[index]!) return -1
    if (a[index]! > b[index]!) return 1
  }
  return 0
}

export function desktopCompatibility(
  config: AppConfigDto,
  currentVersion = CURRENT_DESKTOP_VERSION,
): DesktopCompatibility {
  if (typeof config.maintenance !== 'boolean') throw new Error('Invalid maintenance flag')
  if (compareDesktopVersions(config.minimumDesktopVersion, config.latestDesktopVersion) > 0) {
    throw new Error('Invalid Desktop version policy')
  }
  // Validate the installed version even during maintenance so an invalid release build never
  // silently bypasses version enforcement after maintenance is switched off.
  compareDesktopVersions(currentVersion, currentVersion)
  if (config.maintenance) return 'maintenance'
  if (compareDesktopVersions(currentVersion, config.minimumDesktopVersion) < 0)
    return 'update_required'
  if (compareDesktopVersions(currentVersion, config.latestDesktopVersion) < 0)
    return 'update_available'
  return 'ok'
}

export function parseAppConfig(value: unknown, currentVersion = CURRENT_DESKTOP_VERSION): AppConfigDto {
  if (!value || typeof value !== 'object') throw new Error('Invalid app config response')
  const candidate = value as Partial<AppConfigDto>
  if (
    typeof candidate.minimumDesktopVersion !== 'string' ||
    typeof candidate.latestDesktopVersion !== 'string' ||
    typeof candidate.maintenance !== 'boolean'
  ) {
    throw new Error('Invalid app config response')
  }
  const result: AppConfigDto = {
    minimumDesktopVersion: candidate.minimumDesktopVersion,
    latestDesktopVersion: candidate.latestDesktopVersion,
    maintenance: candidate.maintenance,
  }
  // Parsing here makes malformed server policy fail before auth/session restoration.
  desktopCompatibility(result, currentVersion)
  return result
}

export async function fetchAppConfig(
  apiUrl: string,
  currentVersion = CURRENT_DESKTOP_VERSION,
): Promise<AppConfigDto> {
  const response = await fetch(`${apiUrl.replace(/\/$/, '')}/app-config`, {
    method: 'GET',
    cache: 'no-store',
    headers: { accept: 'application/json' },
  })
  if (!response.ok) throw new Error(`APP_CONFIG_${response.status}`)
  return parseAppConfig(await response.json(), currentVersion)
}
