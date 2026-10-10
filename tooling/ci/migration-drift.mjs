import { execFileSync } from 'node:child_process'
import process from 'node:process'

const command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'

execFileSync(command, ['db:generate'], {
  stdio: 'inherit',
  env: { ...process.env, CI: '1' },
})

const status = execFileSync(
  'git',
  ['status', '--porcelain', '--untracked-files=all', '--', 'packages/db/migrations'],
  { encoding: 'utf8' },
).trim()

if (status) {
  console.error('Drizzle schema and committed migration metadata are out of sync:')
  console.error(status)
  console.error(
    'Regenerate migrations with the pinned repository toolchain and commit the exact SQL, journal and snapshot output.',
  )
  process.exit(1)
}

console.log('Drizzle migration drift: clean')
