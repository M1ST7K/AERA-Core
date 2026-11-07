import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const deploy = readFileSync(new URL('../../infra/deploy/deploy.sh', import.meta.url), 'utf8')
const server = readFileSync(new URL('../../apps/api/src/server.ts', import.meta.url), 'utf8')
const voice = readFileSync(new URL('../../apps/api/src/ask-aera-voice.ts', import.meta.url), 'utf8')

test('production runtime passes the opt-in STT flag and never implicitly enables audio', () => {
  assert.ok(root.length > 0)
  assert.match(deploy, /local flag_keys=\([^\n]*AERA_ASK_VOICE_STT_ENABLED\)/)
  assert.match(deploy, /grep -qE "\^\$\{key\}=\(true\|false\)\$"/)
  assert.match(deploy, /grep "\^\$\{key\}=" "\$RUNTIME_ENV_FILE" >> "\$RUNTIME_SHARED_ENV_FILE"/)
  assert.match(server, /process\.env\['AERA_ASK_VOICE_STT_ENABLED'\] === 'true'/)
  assert.match(server, /config\.mode === 'production'/)
  assert.match(server, /AERA_ASK_VOICE_STT_WORKSPACE_IDS/)
  assert.match(deploy, /voice STT requires a workspace allowlist/)
  assert.match(deploy, /voice STT requires Cloud\.ru API key/)
  assert.match(voice, /voiceEnabledFor\(actor\.workspaceId\)/)
  assert.match(voice, /deps\.allowedWorkspaceIds\?\.has\(workspaceId\) === true/)
  assert.match(voice, /x-aera-voice-consent/)
})
