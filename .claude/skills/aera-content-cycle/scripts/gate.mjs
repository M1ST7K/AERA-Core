import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, extname, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export function validateContract(c, a, digest, observations, now) {
  const errors = []
  const check = (ok, code) => { if (!ok) errors.push(code) }
  const obj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
  const str = (x) => typeof x === 'string' && x.trim().length > 0
  const sha = (x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)
  const date = (x) => str(x) && Number.isFinite(Date.parse(x))
  const fields = ['id', 'workbookVersion', 'slotId', 'channel', 'topicFamily', 'visualFamily', 'mechanism']
  if (!obj(c) || !obj(a)) return ['INVALID_OBJECT']
  check(c.schemaVersion === 1 && a.schemaVersion === 1, 'SCHEMA_VERSION')
  check(sha(digest), 'CANDIDATE_HASH')
  for (const f of fields) check(str(c[f]), 'CANDIDATE_' + f)
  check(!new Set(['S02', 'S04', 'S06', 'S08', 'S13', 'S15', 'S17']).has(String(c.id).trim().toUpperCase()), 'OWNER_EXCLUDED_ID')
  check(Number.isSafeInteger(c.revision) && c.revision > 0, 'REVISION')
  check(['post', 'short', 'original'].includes(c.format), 'FORMAT')
  check(['editorial', 'consideration', 'product'].includes(c.purpose), 'PURPOSE')
  check(str(c.audience) && str(c.hypothesis), 'AUDIENCE_HYPOTHESIS')
  const concepts = Array.isArray(c.concepts) ? c.concepts : []
  const normalized = concepts.filter(str).map((x) => x.trim().toLowerCase().replace(/\s+/g, ' '))
  check(normalized.length === concepts.length && new Set(normalized).size >= (c.format === 'original' ? 1 : 3), 'CONCEPTS')
  const artifacts = Array.isArray(c.artifacts) ? c.artifacts : []
  const seen = new Set()
  const media = []
  for (const f of artifacts) {
    if (!obj(f) || !str(f.path) || !str(f.role) || !sha(f.sha256)) {
      errors.push('ARTIFACT_METADATA')
      continue
    }
    check(!seen.has(f.path), 'DUPLICATE_PATH')
    seen.add(f.path)
    const actual = Object.hasOwn(observations, f.path) ? observations[f.path] : null
    check(obj(actual) && actual.sha256 === f.sha256 && actual.size > 0, 'ARTIFACT_HASH:' + f.path)
    if (f.role === 'media') {
      media.push(f)
      const m = actual?.media
      check(obj(m) && m.valid === true && m.width >= 720 && m.height >= 720, 'MEDIA_PROBE:' + f.path)
      if (c.format === 'post') check(m?.kind === 'image', 'MEDIA_KIND')
      else {
        check(m?.kind === 'video' && m.height > m.width, 'VIDEO_VERTICAL')
        const d = m?.seconds
        check(Number.isFinite(d) && (c.format === 'short' ? d >= 29.5 && d <= 30.5 : d >= 90 && d <= 120.5), 'DURATION')
      }
    }
  }
  for (const role of ['caption', 'sources', 'review-log', 'technical-report', 'topic-brief', 'concept-brief']) {
    check(artifacts.filter((f) => f?.role === role).length === 1, 'REQUIRED_ROLE:' + role)
  }
  check(c.format === 'post' ? media.length >= 1 : media.length === 1, 'MEDIA_COUNT')
  const carousel = c.format === 'post' && media.length > 1
  const video = c.format === 'short' || c.format === 'original'
  if (carousel) {
    check(artifacts.filter((f) => f?.role === 'slide-map').length === 1, 'REQUIRED_ROLE:slide-map')
    check(new Set(media.map((f) => f.sha256)).size === media.length, 'CAROUSEL_DUPLICATE_MEDIA')
    const first = observations[media[0].path]?.media
    check(media.every((f) => {
      const m = observations[f.path]?.media
      return !!first && !!m && m.width === first.width && m.height === first.height
    }), 'CAROUSEL_DIMENSIONS')
    check(media.every((f) => {
      const m = observations[f.path]?.media
      return !!m && Number.isSafeInteger(m.width) && Number.isSafeInteger(m.height) && m.width * 4 === m.height * 3
    }), 'CAROUSEL_ASPECT_RATIO')
  }
  if (video) {
    for (const role of ['edit-plan', 'shot-review-log']) check(artifacts.filter((f) => f?.role === role).length === 1, 'REQUIRED_ROLE:' + role)
  }
  if (c.purpose === 'product') check(artifacts.some((f) => f?.role === 'product-proof'), 'PRODUCT_PROOF')
  check(a.candidateSha256 === digest, 'AUTHORITY_CANDIDATE_HASH')
  const runs = Array.isArray(a.runs) ? a.runs : []
  const required = ['producer', 'smm-strategist', 'commercial-strategist', 'independent-critic', 'art-director', 'fact-checker']
  if (c.format === 'post') required.push('researcher', 'copywriter')
  if (c.format === 'short') required.push('creative-director', 'screenwriter')
  const allowed = new Set(['producer', 'smm-strategist', 'commercial-strategist', 'independent-critic', 'art-director', 'fact-checker', 'researcher', 'copywriter', 'creative-director', 'screenwriter'])
  const runIds = new Set()
  for (const run of runs) {
    if (!obj(run)) { errors.push('RUN_INVALID'); continue }
    const role = String(run.agent).replace(/^aera-media-/, '')
    check(run.agent === 'aera-media-' + role && allowed.has(role), 'WORKER_ROLE')
    check(run.model === (role === 'independent-critic' ? 'claude-opus-5-5' : 'claude-sonnet-5-5'), 'WORKER_MODEL:' + role)
    check(str(run.runId) && !runIds.has(run.runId) && str(run.runtimeEvidence), 'WORKER_EVIDENCE:' + role)
    runIds.add(run.runId)
    check(run.candidateSha256 === digest && run.status === 'COMPLETE', 'WORKER_REVISION:' + role)
  }
  for (const role of required) check(runs.some((r) => r?.agent === 'aera-media-' + role && r.status === 'COMPLETE'), 'MISSING_WORKER:' + role)
  const preflight = a.preflight ?? {}
  check(date(preflight.productionStartedAt) && Date.parse(preflight.productionStartedAt) <= now, 'PRODUCTION_START')
  for (const stage of ['topic', 'concept']) {
    const receipt = preflight[stage] ?? {}
    const brief = artifacts.find((f) => f?.role === stage + '-brief')
    check(receipt.agent === 'aera-media-independent-critic' && receipt.model === 'claude-opus-5-5', 'PREFLIGHT_MODEL:' + stage)
    check(str(receipt.runId) && !runIds.has(receipt.runId) && str(receipt.runtimeEvidence), 'PREFLIGHT_INDEPENDENCE:' + stage)
    runIds.add(receipt.runId)
    check(receipt.verdict === 'PASS' && !!brief && sha(receipt.inputSha256) && receipt.inputSha256 === brief.sha256 && str(receipt.lineageEvidence), 'PREFLIGHT_ACCEPTANCE:' + stage)
    check(date(receipt.reviewedAt) && date(preflight.productionStartedAt) && Date.parse(receipt.reviewedAt) < Date.parse(preflight.productionStartedAt), 'PREFLIGHT_BEFORE_PRODUCTION:' + stage)
  }
  check(date(preflight.topic?.reviewedAt) && date(preflight.concept?.reviewedAt) && Date.parse(preflight.topic.reviewedAt) <= Date.parse(preflight.concept.reviewedAt), 'PREFLIGHT_ORDER')
  const critic = a.critic ?? {}
  check(critic.verdict === 'PASS' && critic.candidateSha256 === digest && runs.some((r) => r?.agent === 'aera-media-independent-critic' && r.runId === critic.runId), 'CRITIC_ACCEPTANCE')
  check(date(critic.reviewedAt) && date(preflight.productionStartedAt) && Date.parse(critic.reviewedAt) >= Date.parse(preflight.productionStartedAt) && Date.parse(critic.reviewedAt) <= now, 'CRITIC_DATE')
  const final = a.final ?? {}
  check(final.agent === 'aera-media-final-acceptance' && final.model === 'claude-opus-5-5', 'FINAL_MODEL')
  check(str(final.runId) && !runIds.has(final.runId) && str(final.runtimeEvidence), 'FINAL_INDEPENDENCE')
  check(final.candidateSha256 === digest && final.verdict === 'PASS', 'FINAL_ACCEPTANCE')
  check(date(final.reviewedAt) && date(critic.reviewedAt) && Date.parse(final.reviewedAt) >= Date.parse(critic.reviewedAt) && Date.parse(final.reviewedAt) <= now, 'FINAL_DATE')
  const checks = ['hook', 'originality', 'meaning', 'structure', 'naturalness', 'visual', 'facts', 'product', 'rights', 'legal', 'platform', 'commercial', 'budget', 'technical', 'diversity', 'funnel']
  checks.push('text_slop', 'visual_slop', 'template_diversity', 'stop_scroll', 'native_content', 'creative_approval', 'current_rules', 'higgsfield_web_only')
  if (c.format === 'post') checks.push('typography')
  if (carousel) checks.push('carousel_flow', 'save_value', 'zero_header', 'microfooter')
  if (video) checks.push('edit_dynamics', 'video_stages', 'sound_direction', 'video_anti_slop')
  for (const key of checks) {
    const v = final.checks?.[key]
    const na = ['product', 'funnel'].includes(key) && c.purpose !== 'product' && v?.status === 'NA'
    check(obj(v) && (v.status === 'PASS' || na) && str(v.evidence) && str(v.reason), 'FINAL_CHECK:' + key)
  }
  const authorization = a.authorization ?? {}
  check(authorization.approved === true && str(authorization.authorizationId) && str(authorization.evidence), 'PUBLICATION_AUTHORIZATION')
  for (const key of ['id', 'revision', 'slotId', 'channel']) check(authorization[key] === c[key], 'AUTHORIZATION_' + key)
  check(authorization.candidateSha256 === digest, 'AUTHORIZATION_HASH')
  check(date(authorization.expiresAt) && Date.parse(authorization.expiresAt) > now, 'AUTHORIZATION_EXPIRY')
  check(a.slotState === 'UNPUBLISHED' && str(a.slotEvidence), 'SLOT_STATE')
  return errors
}

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')

function inside(root, path) {
  const rel = relative(root, path)
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

export function inspectArtifacts(candidate, root) {
  const observations = Object.create(null)
  const files = Array.isArray(candidate.artifacts) ? candidate.artifacts : []
  for (const f of files) {
    if (typeof f?.path !== 'string' || isAbsolute(f.path)) throw new Error('INVALID_PATH')
    const path = realpathSync(resolve(root, f.path))
    if (!inside(root, path)) throw new Error('PATH_ESCAPE')
    const stat = statSync(path)
    if (!stat.isFile() || stat.size === 0) throw new Error('NOT_FILE')
    const bytes = readFileSync(path)
    const result = { sha256: hash(bytes), size: bytes.length }
    if (f.role === 'media') {
      const ext = extname(path).toLowerCase()
      const kind = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext)
        ? 'image'
        : ['.mp4', '.mov'].includes(ext) ? 'video' : null
      if (!kind) throw new Error('UNSUPPORTED_MEDIA')
      const probe = spawnSync('ffprobe', [
        '-v', 'error', '-protocol_whitelist', 'file',
        '-show_entries', 'stream=codec_type,width,height,codec_name:format=duration',
        '-of', 'json', path,
      ], { encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024 })
      if (probe.error || probe.status !== 0) throw new Error('FFPROBE_FAILED')
      const parsed = JSON.parse(probe.stdout)
      const stream = parsed.streams?.find((s) => s.codec_type === 'video')
      const imageCodecs = ['png', 'mjpeg', 'webp']
      const videoCodecs = ['h264', 'hevc', 'av1', 'vp9', 'mpeg4', 'prores']
      const valid = !!stream && (kind === 'image'
        ? imageCodecs.includes(stream.codec_name)
        : videoCodecs.includes(stream.codec_name))
      result.media = { kind, valid, width: stream?.width, height: stream?.height,
        seconds: Number(parsed.format?.duration) }
    }
    observations[f.path] = result
  }
  return observations
}

export function checkRelease(candidatePath, authorityPath, now = Date.now()) {
  const candidateFile = realpathSync(candidatePath)
  const authorityFile = realpathSync(authorityPath)
  const root = dirname(candidateFile)
  if (authorityFile === candidateFile || inside(root, authorityFile)) {
    throw new Error('AUTHORITY_MUST_BE_OUTSIDE_CANDIDATE_DIRECTORY')
  }
  const bytes = readFileSync(candidateFile)
  const candidate = JSON.parse(bytes.toString('utf8'))
  const authority = JSON.parse(readFileSync(authorityFile, 'utf8'))
  const observations = inspectArtifacts(candidate, root)
  const errors = validateContract(candidate, authority, hash(bytes), observations, now)
  return { ok: errors.length === 0, candidateSha256: hash(bytes), errors }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4) throw new Error('USAGE: gate.mjs candidate.json authority.json')
    const result = checkRelease(process.argv[2], process.argv[3])
    process.stdout.write(JSON.stringify(result) + '\n')
    process.exitCode = result.ok ? 0 : 1
  } catch (error) {
    process.stderr.write(JSON.stringify({ ok: false, error: String(error.message) }) + '\n')
    process.exitCode = 1
  }
}
