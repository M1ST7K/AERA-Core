import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = fileURLToPath(new URL('../../', import.meta.url))
const script = join(root, 'tooling', 'ci', 'test-production-deploy.sh')

const candidates =
  process.platform === 'win32'
    ? [
        process.env.AERA_BASH,
        join(homedir(), 'Tools', 'PortableGit', 'bin', 'bash.exe'),
        process.env.ProgramFiles && join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe'),
      ].filter(Boolean)
    : [process.env.AERA_BASH, 'bash'].filter(Boolean)
let bash
for (const candidate of candidates) {
  if (candidate === 'bash' || existsSync(candidate)) {
    bash = candidate
    break
  }
}

if (!bash) {
  throw new Error(
    'Bash was not found. Install Git for Windows or set AERA_BASH to the bash executable.',
  )
}

const result = spawnSync(bash, [script], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
})

if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)
