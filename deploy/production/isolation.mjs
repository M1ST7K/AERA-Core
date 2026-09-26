import { readFileSync, realpathSync, statSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { networkInterfaces, userInfo } from 'node:os'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const deny = /cosmo[\s._-]*expert|213[.-]171[.-]12[.-]246/i
const requireSafe = (ok, label) => {
  if (!ok) throw new Error(`AERA isolation: ${label}`)
}
export function rejectForeign(value) {
  requireSafe(!deny.test(decodeURIComponent(String(value))), 'forbidden infrastructure reference')
}
export function validateIdentity(p) {
  rejectForeign(JSON.stringify(p))
  requireSafe(
    p.dedicated === true && p.providerInstanceId?.trim() && p.reviewedBy?.trim(),
    'dedicated VPS evidence required',
  )
  requireSafe(
    /^\d{1,3}(\.\d{1,3}){3}$/.test(p.ipv4) && p.ipv4.split('.').every((x) => +x < 256),
    'explicit VPS IPv4 required',
  )
  requireSafe(p.user === 'aera-deploy' && p.path === '/srv/aera', 'use aera-deploy and /srv/aera')
  requireSafe(/^[a-f0-9]{32}$/.test(p.machineId), 'VPS machine-id required')
  const url = new URL(p.apiOrigin)
  requireSafe(
    url.protocol === 'https:' &&
      url.origin === p.apiOrigin &&
      !url.username &&
      !url.password &&
      !url.hostname.endsWith('.invalid') &&
      !url.hostname.endsWith('.example'),
    'real dedicated HTTPS origin required',
  )
  return p
}
export function validateCompose(c) {
  rejectForeign(JSON.stringify(c))
  requireSafe(c.name === 'aera-production', 'fixed Compose project required')
  requireSafe(
    JSON.stringify(Object.keys(c.services).sort()) ===
      JSON.stringify(['api', 'db', 'migrate', 'worker']),
    'unexpected services',
  )
  requireSafe(
    Object.keys(c.networks).join() === 'aera' &&
      c.networks.aera.name === 'aera-production_aera' &&
      !c.networks.aera.external &&
      !c.networks.aera.driver_opts &&
      (!c.networks.aera.driver || c.networks.aera.driver === 'bridge'),
    'dedicated network required',
  )
  requireSafe(
    Object.keys(c.volumes).join() === 'aera_pgdata' &&
      c.volumes.aera_pgdata.name === 'aera-production_aera_pgdata' &&
      !c.volumes.aera_pgdata.external &&
      !c.volumes.aera_pgdata.driver_opts,
    'dedicated volume required',
  )
  for (const [name, s] of Object.entries(c.services)) {
    requireSafe(
      !s.privileged &&
        !s.network_mode &&
        !s.pid &&
        !s.devices &&
        !s.extra_hosts &&
        !s.external_links &&
        !s.volumes_from &&
        !s.container_name &&
        !s.cap_add,
      'unsafe container options',
    )
    requireSafe(Object.keys(s.networks).join() === 'aera', 'unexpected container network')
    requireSafe(
      !s.ports?.length ||
        (name === 'api' &&
          s.ports.length === 1 &&
          s.ports[0].host_ip === '127.0.0.1' &&
          +s.ports[0].target === 8787 &&
          +s.ports[0].published === 8787),
      'unexpected published port',
    )
    if (name === 'db') {
      requireSafe(
        s.image === 'postgres:17-alpine' &&
          s.environment.POSTGRES_DB === 'aera' &&
          s.environment.POSTGRES_USER === 'aera',
        'dedicated PostgreSQL required',
      )
      requireSafe(
        s.volumes?.length === 1 &&
          s.volumes[0].type === 'volume' &&
          s.volumes[0].source === 'aera_pgdata' &&
          s.volumes[0].target === '/var/lib/postgresql/data',
        'unexpected PostgreSQL volume',
      )
    } else {
      requireSafe(
        s.image === 'aera-app:prod' && !s.volumes?.length,
        'unexpected app image or mount',
      )
      const db = new URL(s.environment.DATABASE_URL)
      requireSafe(
        ['postgres:', 'postgresql:'].includes(db.protocol) &&
          db.hostname === 'db' &&
          (!db.port || db.port === '5432') &&
          db.username === 'aera' &&
          db.pathname === '/aera' &&
          !db.search &&
          !db.hash,
        'database must be aera@db:5432/aera without overrides',
      )
      requireSafe(
        decodeURIComponent(db.password).length >= 32 &&
          decodeURIComponent(db.password) === c.services.db.environment.POSTGRES_PASSWORD,
        'fresh matching database credentials required',
      )
      requireSafe(s.environment.AERA_ENV === 'production', 'production environment required')
    }
  }
}
export function validateInventory(containers, networks, volumes) {
  rejectForeign(JSON.stringify({ containers, networks, volumes }))
  requireSafe(
    containers.every((c) => c.Config?.Labels?.['com.docker.compose.project'] === 'aera-production'),
    'non-AERA containers on dedicated daemon',
  )
  requireSafe(
    networks.every((n) => ['bridge', 'host', 'none', 'aera-production_aera'].includes(n)),
    'non-AERA Docker network',
  )
  requireSafe(
    volumes.every((v) => v === 'aera-production_aera_pgdata'),
    'non-AERA Docker volume',
  )
}
export async function preflight(root) {
  // This file is provisioned only AFTER provider-console verification of a separate VM.
  const marker = '/etc/aera/isolation.json'
  for (const directory of ['/etc', '/etc/aera']) {
    const info = statSync(directory)
    requireSafe(
      info.uid === 0 && (info.mode & 0o022) === 0 && realpathSync(directory) === directory,
      'identity directory must be root-controlled',
    )
  }
  const st = statSync(marker)
  requireSafe(
    st.uid === 0 && (st.mode & 0o022) === 0 && realpathSync(marker) === marker,
    'identity must be root-owned, non-writable, non-symlink',
  )
  const p = validateIdentity(JSON.parse(readFileSync(marker, 'utf8')))
  requireSafe(
    realpathSync(root) === p.path && userInfo().username === p.user,
    'wrong deploy path or system account',
  )
  requireSafe(
    readFileSync('/etc/machine-id', 'utf8').trim() === p.machineId,
    'wrong VPS machine identity',
  )
  const addresses = Object.values(networkInterfaces())
    .flat()
    .map((x) => x.address)
  addresses.forEach(rejectForeign)
  requireSafe(addresses.includes(p.ipv4), 'VPS address is not a local interface')
  const resolved = await lookup(new URL(p.apiOrigin).hostname, { all: true })
  requireSafe(
    resolved.length > 0 && resolved.every((x) => x.address === p.ipv4),
    'API DNS must resolve only to verified VPS IPv4',
  )
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('DOCKER_') || key.startsWith('COMPOSE_') || key === 'AERA_COMPOSE_FILE')
      requireSafe(false, 'Docker/Compose overrides forbidden')
  }
  requireSafe(
    !process.env.AERA_PUBLIC_HEALTH_URL ||
      process.env.AERA_PUBLIC_HEALTH_URL === `${p.apiOrigin}/v1/health`,
    'health origin mismatch',
  )
  const docker = (args) =>
    execFileSync('docker', ['--host', 'unix:///var/run/docker.sock', ...args], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    })
  // Inspect names AND configuration of existing resources, including stopped containers.
  const ids = docker(['ps', '-aq']).trim().split(/\s+/).filter(Boolean)
  const names = (args) => docker(args).trim().split(/\s+/).filter(Boolean)
  validateInventory(
    ids.length ? JSON.parse(docker(['inspect', ...ids])) : [],
    names(['network', 'ls', '--format', '{{.Name}}']),
    names(['volume', 'ls', '--format', '{{.Name}}']),
  )
  const compose = JSON.parse(
    docker([
      'compose',
      '--project-name',
      'aera-production',
      '--env-file',
      '/dev/null',
      '-f',
      `${root}/deploy/production/compose.yml`,
      'config',
      '--format',
      'json',
    ]),
  )
  validateCompose(compose)
  return `${p.apiOrigin}/v1/health`
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(await preflight(process.argv[2]))
  } catch {
    // Docker config/inspect errors can contain secrets; never echo their raw output.
    process.stderr.write(
      'AERA isolation preflight failed; verify dedicated VPS identity, DNS, account, environment and Compose configuration. No deployment authorized.\n',
    )
    process.exitCode = 1
  }
}
