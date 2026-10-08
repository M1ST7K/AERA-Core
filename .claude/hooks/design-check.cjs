// PostToolUse adapter for the vendored ECC design-quality hook (ecc-design-quality-check.cjs).
// The ECC script prints its checklist on stderr, which Claude Code does not show the model for a
// successful hook; this adapter returns it as additionalContext instead. Read-only, no network.
'use strict'
const { run } = require('./ecc-design-quality-check.cjs')
let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  if (raw.length < 1024 * 1024) raw += chunk
})
process.stdin.on('end', () => {
  const result = run(raw)
  if (result.stderr)
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: result.stderr },
      }),
    )
  process.exit(0)
})
