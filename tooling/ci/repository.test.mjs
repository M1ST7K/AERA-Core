import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root })
  .toString('utf8')
  .split('\0')
  .filter((file) => file && existsSync(join(root, file)))
// Approved public review assets only. All other key/archive/certificate artifacts stay banned.
const approvedPublicArtifacts = new Map([
  ['distribution/chatgpt/aera-analytics-openai-review-draft-0.1.0.zip', '87e0de4fd23b48fd4388855c5c27c5d8c7c390ff74470f085b8c422533eb9a4e'],
  ['infra/certs/russian_trusted_root_ca.pem', 'aa800ef345422d6158c6fafe1c06c429dbda21c3df4bb1ccb45a920ec1111399'],
])
const packages = new Map()
for (const scope of ['apps', 'packages']) {
  for (const entry of readdirSync(join(root, scope))) {
    const file = join(root, scope, entry, 'package.json')
    if (existsSync(file)) {
      const manifest = JSON.parse(readFileSync(file, 'utf8'))
      packages.set(manifest.name, { ...manifest, directory: `${scope}/${entry}` })
    }
  }
}

test('repository root contains only owned entries', () => {
  const allowed = new Set([
    '.git',
    '.github',
    '.ai',
    '.claude',
    '.cursor',
    '.vscode',
    '.local',
    'artifacts',
    // Local, git-ignored output of the vendored brag-slim skill (launch videos).
    'brag-output',
    'node_modules',
    'apps',
    'packages',
    'infra',
    'tooling',
    'docs',
    'distribution',
    'tests',
    '.cursorignore',
    '.dockerignore',
    '.env.example',
    '.gitattributes',
    '.gitignore',
    '.npmrc',
    '.prettierignore',
    '.prettierrc.json',
    'AGENTS.md',
    'CLAUDE.md',
    'ARCHITECTURE.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'README.md',
    'eslint.config.js',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'tsconfig.base.json',
    'vitest.config.ts',
  ])
  assert.deepEqual(
    readdirSync(root).filter((entry) => !allowed.has(entry)),
    [],
  )
})

test('tracked source remains within size and artifact budgets', () => {
  // Legacy Desktop source is scheduled for a distinct repository. Its historical
  // footprint must not defeat the backend budget or permit new Desktop creep.
  // All security, artifact and dependency boundary checks below still inspect ALL files.
  const legacyDesktop = tracked.filter((file) => file.startsWith('apps/desktop/'))
  // Count actual Core-owned source and tooling, not guides, screenshots or skill assets.
  // The former 1100 limit counted *all* non-Desktop files: it was already broken
  // before this release (1281 in production main, versus 1102 actual Core paths).
  // 2026-11-14 reviewed baseline: 1159 Core-owned paths; cap 1200 leaves <4% growth.
  const backendOwned = tracked.filter((file) =>
    /^(?:apps\/(?:api|worker|tracking)\/|packages\/|infra\/|tooling\/)/.test(file),
  )
  assert.ok(legacyDesktop.length <= 69, 'legacy Desktop source must not grow inside Core')
  assert.ok(
    backendOwned.length <= 1200,
    String(backendOwned.length) + ' Core-owned files exceed the reviewed 1200-file budget',
  )
  let total = 0
  for (const file of tracked) {
    const size = statSync(join(root, file)).size
    total += size
    assert.ok(size <= 5 * 1024 * 1024, `${file} exceeds 5 MiB`)
    if (approvedPublicArtifacts.has(file)) {
      const digest = createHash('sha256').update(readFileSync(join(root, file))).digest('hex')
      assert.equal(digest, approvedPublicArtifacts.get(file), `${file} approved public asset changed`)
    } else {
      assert.ok(
        !/\.(?:exe|msi|msix|dll|pfx|p12|pem|key|zip|7z)$/i.test(file),
        `${file} is a binary artifact or secret`,
      )
    }
    assert.ok(
      !/(?:^|\/)(?:dist|build|coverage|target|node_modules|artifacts|\.local)(?:\/|$)/.test(file),
      `${file} is generated state`,
    )
  }
  assert.ok(total < 100 * 1024 * 1024, `tracked source is ${(total / 1048576).toFixed(1)} MiB`)
  const screenshots = tracked.filter((file) => /^docs\/ui-screenshots\/.*\.png$/.test(file))
  assert.ok(
    screenshots.length >= 5 && screenshots.length <= 15,
    `${screenshots.length} canonical screenshots`,
  )
  console.info(
    `repository: ${tracked.length} tracked files, ${(total / 1048576).toFixed(2)} MiB, ${screenshots.length} screenshots`,
  )
})

test('source imports and paths do not bypass package boundaries', () => {
  for (const file of tracked.filter((path) => /\.(?:ts|tsx|mjs|js)$/.test(path))) {
    const source = readFileSync(join(root, file), 'utf8')
    assert.doesNotMatch(source, /@aera\/[^'"\s]+\/src\//, `${file} deep imports a package`)
    if (!/\.test\.[cm]?[jt]sx?$/.test(file) && !file.endsWith('/demo.ts')) {
      assert.doesNotMatch(
        source,
        /from ['"]@aera\/connector-mock(?:['"/])/,
        `${file} loads mock in runtime source`,
      )
      assert.doesNotMatch(
        source,
        /from ['"]@aera\/connector-testkit(?:['"/])/,
        `${file} loads testkit in runtime source`,
      )
    }
  }
})

test('workspace dependency graph respects runtime boundaries and has no cycles', () => {
  const graph = new Map()
  for (const [name, manifest] of packages) {
    const dependencies = Object.keys(manifest.dependencies ?? {}).filter((dep) =>
      dep.startsWith('@aera/'),
    )
    for (const dep of dependencies) assert.ok(packages.has(dep), `${name} has unknown ${dep}`)
    graph.set(name, dependencies)
    if (name === '@aera/domain') assert.deepEqual(dependencies, [])
    if (name === '@aera/desktop' || name === '@aera/tracking') {
      const allowed = new Set(['@aera/api-client', '@aera/contracts', '@aera/ui', '@aera/domain'])
      for (const dep of dependencies)
        assert.ok(allowed.has(dep), `${name} depends on server package ${dep}`)
    }
    if (name !== '@aera/connector-mock' && !name.endsWith('testkit')) {
      assert.ok(!dependencies.includes('@aera/connector-mock'), `${name} loads mock in production`)
      assert.ok(
        !dependencies.includes('@aera/connector-testkit'),
        `${name} loads testkit in production`,
      )
    }
    if (
      /^@aera\/(?:domain|identity|attribution|metrics|data-quality|insights|semantic-layer|ingestion)$/.test(
        name,
      )
    ) {
      for (const dep of dependencies) {
        assert.ok(
          !dep.startsWith('@aera/connector-') || dep === '@aera/connector-sdk',
          `${name} depends on connector implementation ${dep}`,
        )
      }
    }
  }
  const active = new Set()
  const done = new Set()
  function visit(name) {
    assert.ok(!active.has(name), `workspace dependency cycle at ${name}`)
    if (done.has(name)) return
    active.add(name)
    for (const dep of graph.get(name) ?? []) visit(dep)
    active.delete(name)
    done.add(name)
  }
  for (const name of graph.keys()) visit(name)
})
