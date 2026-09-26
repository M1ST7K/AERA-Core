import test from 'node:test'
import assert from 'node:assert/strict'
import {
  rejectForeign,
  validateInventory,
  validateIdentity,
  validateCompose,
} from '../../deploy/production/isolation.mjs'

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
  const environment = {
    AERA_ENV: 'production',
    DATABASE_URL: `postgresql://aera:${'x'.repeat(32)}@db:5432/aera`,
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
          POSTGRES_PASSWORD: 'x'.repeat(32),
        },
        networks: { aera: {} },
        volumes: [{ type: 'volume', source: 'aera_pgdata', target: '/var/lib/postgresql/data' }],
      },
      ...Object.fromEntries(
        ['api', 'migrate', 'worker'].map((name) => [
          name,
          { image: 'aera-app:prod', environment: { ...environment }, networks: { aera: {} } },
        ]),
      ),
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
    'password mismatch',
    (c) => {
      c.services.db.environment.POSTGRES_PASSWORD = 'other'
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
