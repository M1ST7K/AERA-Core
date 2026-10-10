import test from 'node:test'
import assert from 'node:assert/strict'
import {
  rejectForeign,
  validateInventory,
  validateIdentity,
  validateCompose,
} from '../../infra/isolation/isolation.mjs'

const identity = () => ({
  dedicated: true,
  providerInstanceId: 'test-vm',
  reviewedBy: 'test-operator',
  ipv4: '192.0.2.10',
  user: 'aera-deploy',
  path: '/srv/aera',
  machineId: 'a'.repeat(32),
  apiOrigin: 'https://aera.test',
})
const compose = () => {
  const password = 'x'.repeat(32)
  const databaseUrl = `postgresql://aera:${password}@db:5432/aera`
  const hardened = {
    image: 'aera-app:prod',
    read_only: true,
    cap_drop: ['ALL'],
    security_opt: ['no-new-privileges:true'],
    pids_limit: 256,
    networks: { aera: {} },
  }
  return {
    name: 'aera-production',
    networks: { aera: { name: 'aera-production_aera' } },
    volumes: { aera_pgdata: { name: 'aera-production_aera_pgdata' } },
    services: {
      db: {
        image: 'postgres:17-alpine',
        environment: {
          POSTGRES_DB: 'aera',
          POSTGRES_USER: 'aera',
          POSTGRES_PASSWORD: password,
        },
        pids_limit: 256,
        networks: { aera: {} },
        volumes: [{ type: 'volume', source: 'aera_pgdata', target: '/var/lib/postgresql/data' }],
      },
      migrate: {
        ...hardened,
        environment: { DATABASE_URL: databaseUrl },
      },
      api: {
        ...hardened,
        environment: {
          AERA_ENV: 'production',
          DATABASE_URL: databaseUrl,
          AERA_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString('base64'),
          AERA_AUTH_PROVIDER: 'password',
          AERA_AUTH_REGISTRATION: 'open',
          AERA_API_CORS_ORIGINS: 'tauri://localhost',
        },
        healthcheck: {
          test: [
            'CMD',
            'node',
            '-e',
            "fetch('http://127.0.0.1:8787/v1/health/ready').then(r=>process.exit(r.ok?0:1))",
          ],
        },
      },
      worker: {
        ...hardened,
        environment: {
          AERA_ENV: 'production',
          DATABASE_URL: databaseUrl,
          AERA_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString('base64'),
        },
        healthcheck: {
          test: [
            'CMD',
            'node',
            '-e',
            "fetch('http://127.0.0.1:8788/health/ready').then(r=>process.exit(r.ok?0:1))",
          ],
        },
      },
    },
  }
}
test('explicit dedicated identity and isolated Compose accepted', () => {
  validateIdentity(identity())
  validateCompose(compose())
})
for (const value of [
  'CosmoExpert',
  '/srv/cosmo-expert',
  'postgres://cosmoexpert@db/aera',
  '213.171.12.246',
  'aera-api.213-171-12-246.sslip.io',
  '%63osmoexpert',
]) {
  test(`foreign reference rejected: ${value}`, () => assert.throws(() => rejectForeign(value)))
}
for (const [field, value] of Object.entries({
  dedicated: false,
  providerInstanceId: '',
  reviewedBy: '',
  ipv4: '213.171.12.246',
  user: 'root',
  path: '/srv/shared',
  machineId: '',
  apiOrigin: 'https://aera-api.invalid',
})) {
  test(`identity rejects ${field}`, () =>
    assert.throws(() => validateIdentity({ ...identity(), [field]: value })))
}
for (const [name, mutate] of [
  [
    'external DB',
    (c) => {
      c.services.api.environment.DATABASE_URL = `postgres://aera:${'x'.repeat(32)}@remote/aera`
    },
  ],
  [
    'DB query override',
    (c) => {
      c.services.api.environment.DATABASE_URL += '?host=remote'
    },
  ],
  [
    'wrong DB name',
    (c) => {
      c.services.api.environment.DATABASE_URL = c.services.api.environment.DATABASE_URL.replace(
        '/aera',
        '/shared',
      )
    },
  ],
  [
    'wrong DB user',
    (c) => {
      c.services.api.environment.DATABASE_URL = c.services.api.environment.DATABASE_URL.replace(
        'aera:',
        'shared:',
      )
    },
  ],
  [
    'external network',
    (c) => {
      c.networks.aera.external = true
    },
  ],
  [
    'external volume',
    (c) => {
      c.volumes.aera_pgdata.external = true
    },
  ],
  [
    'volume driver mount',
    (c) => {
      c.volumes.aera_pgdata.driver_opts = { device: '/srv/shared' }
    },
  ],
  [
    'bind mount',
    (c) => {
      c.services.api.volumes = [{ type: 'bind', source: '/srv/shared' }]
    },
  ],
  [
    'host network',
    (c) => {
      c.services.api.network_mode = 'host'
    },
  ],
  [
    'privileged container',
    (c) => {
      c.services.api.privileged = true
    },
  ],
  [
    'public DB',
    (c) => {
      c.services.db.ports = [{ published: '5432' }]
    },
  ],
  [
    'shared project',
    (c) => {
      c.name = 'shared'
    },
  ],
  [
    'unexpected service',
    (c) => {
      c.services.other = {}
    },
  ],
  [
    'app writable root filesystem',
    (c) => {
      c.services.api.read_only = false
    },
  ],
  [
    'app default Linux capabilities',
    (c) => {
      c.services.worker.cap_drop = []
    },
  ],
  [
    'database receives application encryption key',
    (c) => {
      c.services.db.environment.AERA_CREDENTIALS_KEY = Buffer.alloc(32, 1).toString('base64')
    },
  ],
  [
    'worker receives API auth configuration',
    (c) => {
      c.services.worker.environment.AERA_AUTH_PROVIDER = 'password'
    },
  ],
  [
    'migration receives application credentials key',
    (c) => {
      c.services.migrate.environment.AERA_CREDENTIALS_KEY = Buffer.alloc(32, 2).toString('base64')
    },
  ],
  [
    'password mismatch',
    (c) => {
      c.services.db.environment.POSTGRES_PASSWORD = 'other'
    },
  ],
  [
    'API liveness used as readiness',
    (c) => {
      c.services.api.healthcheck.test = [
        'CMD',
        'node',
        '-e',
        "fetch('http://127.0.0.1:8787/v1/health/live')",
      ]
    },
  ],
  [
    'worker liveness used as readiness',
    (c) => {
      c.services.worker.healthcheck.test = [
        'CMD',
        'node',
        '-e',
        "fetch('http://127.0.0.1:8788/health/live')",
      ]
    },
  ],
]) {
  test(`Compose rejects ${name}`, () => {
    const c = compose()
    mutate(c)
    assert.throws(() => validateCompose(c))
  })
}

test('dedicated daemon inventory', () => {
  validateInventory([], ['bridge', 'host', 'none'], [])
  validateInventory(
    [{ Config: { Labels: { 'com.docker.compose.project': 'aera-production' } } }],
    ['aera-production_aera'],
    ['aera-production_aera_pgdata'],
  )
  assert.throws(() => validateInventory([{ Config: { Labels: {} } }], [], []))
  assert.throws(() => validateInventory([], ['shared'], []))
  assert.throws(() => validateInventory([], [], ['shared']))
})
