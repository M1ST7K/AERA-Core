import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { validateContract, inspectArtifacts, checkRelease } from './gate.mjs'

function fixture() {
  const digest = 'a'.repeat(64), fileHash = 'b'.repeat(64), now=Date.parse('2026-11-28T15:00:00Z')
  const c={schemaVersion:1,id:'P01A',revision:2,workbookVersion:'V7',slotId:'pilot-vk',channel:'vk',format:'post',purpose:'editorial',topicFamily:'economics',visualFamily:'photo',mechanism:'contrast',audience:'owners',hypothesis:'save',concepts:['object','scene','graph'],artifacts:['media','caption','sources','review-log','technical-report','topic-brief','concept-brief'].map(role=>({role,path:role+'.test',sha256:fileHash}))}
  const observations=Object.fromEntries(c.artifacts.map(f=>[f.path,{sha256:fileHash,size:5,...(f.role==='media'?{media:{valid:true,kind:'image',width:1080,height:1350}}:{})}]))
  const roles=['producer','smm-strategist','commercial-strategist','independent-critic','art-director','fact-checker','researcher','copywriter']
  const runs=roles.map(role=>({agent:'aera-media-'+role,model:role==='independent-critic'?'claude-opus-5-5':'claude-sonnet-5-5',runId:role,runtimeEvidence:'synthetic-fixture-only',candidateSha256:digest,status:'COMPLETE'}))
  const a={schemaVersion:1,candidateSha256:digest,runs,critic:{runId:'independent-critic',candidateSha256:digest,verdict:'PASS'},final:{agent:'aera-media-final-acceptance',model:'claude-opus-5-5',runId:'final',runtimeEvidence:'synthetic-fixture-only',candidateSha256:digest,verdict:'PASS',reviewedAt:'2026-11-28T14:00:00Z',checks:Object.fromEntries(['hook','originality','meaning','structure','naturalness','visual','facts','product','rights','legal','platform','commercial','budget','technical','diversity','funnel'].map(key=>[key,{status:'PASS',reason:'synthetic test',evidence:'fixture'}]))},authorization:{approved:true,authorizationId:'test-only',evidence:'fixture',id:c.id,revision:c.revision,slotId:c.slotId,channel:c.channel,candidateSha256:digest,expiresAt:'2026-11-29T15:00:00Z'},slotState:'UNPUBLISHED',slotEvidence:'fixture'}
  a.preflight = {
    productionStartedAt: '2026-11-28T13:00:00Z',
    topic: {agent:'aera-media-independent-critic',model:'claude-opus-5-5',runId:'topic',runtimeEvidence:'fixture',verdict:'PASS',inputSha256:fileHash,lineageEvidence:'fixture',reviewedAt:'2026-11-28T11:00:00Z'},
    concept: {agent:'aera-media-independent-critic',model:'claude-opus-5-5',runId:'concept',runtimeEvidence:'fixture',verdict:'PASS',inputSha256:fileHash,lineageEvidence:'fixture',reviewedAt:'2026-11-28T12:00:00Z'},
  }
  a.critic.reviewedAt = '2026-11-28T13:30:00Z'
  for (const key of ['text_slop','visual_slop','template_diversity','stop_scroll','native_content','typography','creative_approval','current_rules','higgsfield_web_only']) a.final.checks[key] = {status:'PASS',evidence:'fixture',reason:'fixture'}
  return {c,a,digest,observations,now}
}

const cases = [
  ["valid", ()=>{}, null],
  ["missing topic brief", ({c})=>{c.artifacts=c.artifacts.filter(f=>f.role!=='topic-brief')}, "REQUIRED_ROLE:topic-brief"],
  ["missing preflight", ({a})=>{delete a.preflight}, "PREFLIGHT_MODEL:topic"],
  ["Sonnet topic review", ({a})=>{a.preflight.topic.model='claude-sonnet-5-5'}, "PREFLIGHT_MODEL:topic"],
  ["concept rejected", ({a})=>{a.preflight.concept.verdict='REWORK'}, "PREFLIGHT_ACCEPTANCE:concept"],
  ["changed topic brief", ({a})=>{a.preflight.topic.inputSha256='c'.repeat(64)}, "PREFLIGHT_ACCEPTANCE:topic"],
  ["missing lineage", ({a})=>{delete a.preflight.concept.lineageEvidence}, "PREFLIGHT_ACCEPTANCE:concept"],
  ["reused preflight run", ({a})=>{a.preflight.concept.runId=a.preflight.topic.runId}, "PREFLIGHT_INDEPENDENCE:concept"],
  ["preflight after production", ({a})=>{a.preflight.concept.reviewedAt='2026-11-28T13:01:00Z'}, "PREFLIGHT_BEFORE_PRODUCTION:concept"],
  ["reversed preflight", ({a})=>{a.preflight.topic.reviewedAt='2026-11-28T12:30:00Z'}, "PREFLIGHT_ORDER"],
  ["missing production start", ({a})=>{delete a.preflight.productionStartedAt}, "PRODUCTION_START"],
  ["critic before production", ({a})=>{a.critic.reviewedAt='2026-11-28T12:30:00Z'}, "CRITIC_DATE"],
  ["final before critic", ({a})=>{a.final.reviewedAt='2026-11-28T13:15:00Z'}, "FINAL_DATE"],
  ["final reuses preflight run", ({a})=>{a.final.runId=a.preflight.topic.runId}, "FINAL_INDEPENDENCE"],
  ["text slop", ({a})=>{a.final.checks.text_slop.status='REWORK'}, "FINAL_CHECK:text_slop"],
  ["visual slop", ({a})=>{a.final.checks.visual_slop.status='HOLD'}, "FINAL_CHECK:visual_slop"],
  ["template repetition", ({a})=>{a.final.checks.template_diversity.status='REWORK'}, "FINAL_CHECK:template_diversity"],
  ["missing stop scroll", ({a})=>{delete a.final.checks.stop_scroll}, "FINAL_CHECK:stop_scroll"],
  ["missing native check", ({a})=>{delete a.final.checks.native_content}, "FINAL_CHECK:native_content"],
  ["owner excluded S02", ({c,a})=>{c.id='S02';a.authorization.id=c.id}, "OWNER_EXCLUDED_ID"],
  ["owner excluded S04", ({c,a})=>{c.id='S04';a.authorization.id=c.id}, "OWNER_EXCLUDED_ID"],
  ["owner excluded S06", ({c,a})=>{c.id='S06';a.authorization.id=c.id}, "OWNER_EXCLUDED_ID"],
  ["owner excluded S08", ({c,a})=>{c.id='S08';a.authorization.id=c.id}, "OWNER_EXCLUDED_ID"],
  ["owner excluded S13", ({c,a})=>{c.id='S13';a.authorization.id=c.id}, "OWNER_EXCLUDED_ID"],
  ["owner excluded S15", ({c,a})=>{c.id='S15';a.authorization.id=c.id}, "OWNER_EXCLUDED_ID"],
  ["owner excluded S17", ({c,a})=>{c.id='S17';a.authorization.id=c.id}, "OWNER_EXCLUDED_ID"],
  ["missing latest rules receipt", ({a})=>{delete a.final.checks.current_rules}, "FINAL_CHECK:current_rules"],
  ["stale rules HOLD", ({a})=>{a.final.checks.current_rules.status="HOLD"}, "FINAL_CHECK:current_rules"],
  ["missing Higgsfield route receipt", ({a})=>{delete a.final.checks.higgsfield_web_only}, "FINAL_CHECK:higgsfield_web_only"],
  ["forbidden Higgsfield route", ({a})=>{a.final.checks.higgsfield_web_only.status="HOLD"}, "FINAL_CHECK:higgsfield_web_only"],
  ["missing creative approval", ({a})=>{delete a.final.checks.creative_approval}, "FINAL_CHECK:creative_approval"],
  ["creative approval HOLD", ({a})=>{a.final.checks.creative_approval.status="HOLD"}, "FINAL_CHECK:creative_approval"],
  ["typography rejected", ({a})=>{a.final.checks.typography.status='REWORK'}, "FINAL_CHECK:typography"],
  ["wrong Sonnet", ({a})=>{a.runs[0].model='sonnet'}, "WORKER_MODEL:producer"],
  ["Sonnet cannot be independent critic", ({a})=>{a.runs.find(r=>r.agent==='aera-media-independent-critic').model='claude-sonnet-5-5'}, "WORKER_MODEL:independent-critic"],
  ["missing independent Opus critic", ({a})=>{a.runs=a.runs.filter(r=>r.agent!=='aera-media-independent-critic')}, "MISSING_WORKER:independent-critic"],
  ["wrong Opus", ({a})=>{a.final.model='claude-sonnet-5-5'}, "FINAL_MODEL"],
  ["missing Opus", ({a})=>{delete a.final}, "FINAL_MODEL"],
  ["Opus rework", ({a})=>{a.final.verdict='REWORK'}, "FINAL_ACCEPTANCE"],
  ["same run", ({a})=>{a.final.runId=a.runs[0].runId}, "FINAL_INDEPENDENCE"],
  ["missing evidence", ({a})=>{delete a.final.runtimeEvidence}, "FINAL_INDEPENDENCE"],
  ["old revision", ({a})=>{a.final.candidateSha256='c'.repeat(64)}, "FINAL_ACCEPTANCE"],
  ["changed media", ({observations})=>{observations['media.test'].sha256='c'.repeat(64)}, "ARTIFACT_HASH:media.test"],
  ["missing file", ({observations})=>{delete observations['media.test']}, "ARTIFACT_HASH:media.test"],
  ["missing check", ({a})=>{delete a.final.checks.visual}, "FINAL_CHECK:visual"],
  ["fact HOLD", ({a})=>{a.final.checks.facts.status='HOLD'}, "FINAL_CHECK:facts"],
  ["missing worker", ({a})=>{a.runs=a.runs.filter(r=>r.agent!=='aera-media-fact-checker')}, "MISSING_WORKER:fact-checker"],
  ["critic rework", ({a})=>{a.critic.verdict='REWORK'}, "CRITIC_ACCEPTANCE"],
  ["wrong slot", ({a})=>{a.authorization.slotId='wrong'}, "AUTHORIZATION_slotId"],
  ["wrong channel", ({a})=>{a.authorization.channel='wrong'}, "AUTHORIZATION_channel"],
  ["expired", ({a})=>{a.authorization.expiresAt='2020-01-01'}, "AUTHORIZATION_EXPIRY"],
  ["not authorized", ({a})=>{a.authorization.approved=false}, "PUBLICATION_AUTHORIZATION"],
  ["already published", ({a})=>{a.slotState='PUBLISHED'}, "SLOT_STATE"],
  ["invalid media", ({observations})=>{observations['media.test'].media.valid=false}, "MEDIA_PROBE:media.test"],
  ["duplicate concepts", ({c})=>{c.concepts=['same','same','same']}, "CONCEPTS"],
  ["product proof absent", ({c})=>{c.purpose='product'}, "PRODUCT_PROOF"],
  ["product NA", ({c,a})=>{c.purpose='product';a.final.checks.product.status='NA'}, "FINAL_CHECK:product"],
]
for (const [name, mutate, expected] of cases) {
  test(name, () => {
    const f = fixture()
    mutate(f)
    const errors = validateContract(f.c, f.a, f.digest, f.observations, f.now)
    if (expected === null) assert.deepEqual(errors, [])
    else assert.ok(errors.includes(expected), errors.join(', '))
  })
}

test('actual file hash and relative path checks', () => {
  const root = mkdtempSync(join(tmpdir(), 'aera-gate-'))
  try {
    const work = join(root, 'candidate')
    mkdirSync(work)
    const payload = 'test asset'
    writeFileSync(join(work, 'caption.txt'), payload)
    writeFileSync(join(root, 'outside.txt'), 'outside')
    const c = { artifacts: [{ role: 'caption', path: 'caption.txt' }] }
    const observed = inspectArtifacts(c, work)
    assert.equal(observed['caption.txt'].sha256, createHash('sha256').update(payload).digest('hex'))
    assert.throws(() => inspectArtifacts({ artifacts: [{ role: 'caption', path: '../outside.txt' }] }, work), /PATH_ESCAPE/)
    // Windows may require developer mode or elevated privileges for symlinks.
    if (process.platform !== 'win32') {
      symlinkSync(join(root, 'outside.txt'), join(work, 'link.txt'))
      assert.throws(() => inspectArtifacts({ artifacts: [{ role: 'caption', path: 'link.txt' }] }, work), /PATH_ESCAPE/)
    }
    writeFileSync(join(work, 'candidate.json'), '{}')
    writeFileSync(join(work, 'authority.json'), '{}')
    assert.throws(() => checkRelease(join(work, 'candidate.json'), join(work, 'authority.json')), /AUTHORITY_MUST_BE_OUTSIDE/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})


test('media agent definitions pin nine Sonnet workers and two separate read-only Opus reviewers', () => {
  const agentDir = fileURLToPath(new URL('../../../agents/', import.meta.url))
  const names = readdirSync(agentDir).filter((name) => /^aera-media-.*\.md$/.test(name))
  assert.equal(names.length, 11)
  let sonnet = 0
  let opus = 0
  for (const name of names) {
    const content = readFileSync(join(agentDir, name), 'utf8')
    const front = content.match(/^---\n([\s\S]*?)\n---\n/)?.[1]
    assert.ok(front, name)
    const model = front.match(/^model: (.+)$/m)?.[1]
    const tools = front.match(/^tools: (.+)$/m)?.[1]?.split(', ').sort()
    assert.ok(tools, name)
    assert.ok(tools.every((tool) => ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'].includes(tool)), name)
    if (['aera-media-final-acceptance.md', 'aera-media-independent-critic.md'].includes(name)) {
      assert.equal(model, 'claude-opus-5-5')
      assert.deepEqual([...tools].sort(), ['Glob', 'Grep', 'Read'])
      opus++
    } else {
      assert.equal(model, 'claude-sonnet-5-5')
      sonnet++
    }
  }
  assert.equal(sonnet, 9)
  assert.equal(opus, 2)
  const cycle = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
  assert.doesNotMatch(cycle, /^disable-model-invocation:\s*true/m)
})

function addArtifact(f, role, media) {
  const path = role + '-' + f.c.artifacts.length + '.test'
  const sha256 = createHash('sha256').update(path).digest('hex')
  f.c.artifacts.push({ role, path, sha256 })
  f.observations[path] = { sha256, size: 5, ...(media ? { media } : {}) }
}

test('carousel must have ordered slide map, equal sizes and Opus flow PASS', () => {
  const f = fixture()
  addArtifact(f, 'media', { valid: true, kind: 'image', width: 1080, height: 1440 })
  let errors = validateContract(f.c, f.a, f.digest, f.observations, f.now)
  assert.ok(errors.includes('REQUIRED_ROLE:slide-map'))
  assert.ok(errors.includes('CAROUSEL_DIMENSIONS'))
  assert.ok(errors.includes('FINAL_CHECK:carousel_flow'))
  const media = f.c.artifacts.filter((item) => item.role === 'media')
  f.observations[media[0].path].media.height = 1440
  addArtifact(f, 'slide-map')
  for (const key of ['carousel_flow','save_value','zero_header','microfooter']) f.a.final.checks[key] = { status: 'PASS', evidence: 'fixture', reason: 'fixture' }
  assert.deepEqual(validateContract(f.c, f.a, f.digest, f.observations, f.now), [])
  for (const key of ['carousel_flow','save_value','zero_header','microfooter']) {
    f.a.final.checks[key].status = 'NA'
    assert.ok(validateContract(f.c, f.a, f.digest, f.observations, f.now).includes('FINAL_CHECK:' + key))
    f.a.final.checks[key].status = 'PASS'
  }
  for (const m of media) f.observations[m.path].media.height = 1350
  assert.ok(validateContract(f.c, f.a, f.digest, f.observations, f.now).includes('CAROUSEL_ASPECT_RATIO'))
  for (const m of media) f.observations[m.path].media.height = 1440
  media[1].sha256 = media[0].sha256
  f.observations[media[1].path].sha256 = media[0].sha256
  assert.ok(validateContract(f.c, f.a, f.digest, f.observations, f.now).includes('CAROUSEL_DUPLICATE_MEDIA'))
})

for (const format of ['short', 'original']) {
  test(format + ' requires edit plan and Opus edit dynamics PASS', () => {
    const f = fixture()
    f.c.format = format
    f.observations['media.test'].media = { valid: true, kind: 'video', width: 1080, height: 1920, seconds: format === 'short' ? 30 : 100 }
    for (const role of ['creative-director', 'screenwriter']) {
      f.a.runs.push({ agent: 'aera-media-' + role, model: 'claude-sonnet-5-5', runId: role, runtimeEvidence: 'fixture', candidateSha256: f.digest, status: 'COMPLETE' })
    }
    const errors = validateContract(f.c, f.a, f.digest, f.observations, f.now)
    assert.ok(errors.includes('REQUIRED_ROLE:edit-plan'))
    assert.ok(errors.includes('FINAL_CHECK:edit_dynamics'))
    assert.ok(errors.includes('REQUIRED_ROLE:shot-review-log'))
    addArtifact(f, 'edit-plan')
    addArtifact(f, 'shot-review-log')
    const videoChecks = ['edit_dynamics', 'video_stages', 'sound_direction', 'video_anti_slop']
    for (const key of videoChecks) f.a.final.checks[key] = { status: 'PASS', evidence: 'fixture', reason: 'fixture' }
    assert.deepEqual(validateContract(f.c, f.a, f.digest, f.observations, f.now), [])
    for (const key of videoChecks) {
      for (const status of ['NA', 'HOLD', 'REWORK']) {
        f.a.final.checks[key].status = status
        assert.ok(validateContract(f.c, f.a, f.digest, f.observations, f.now).includes('FINAL_CHECK:' + key))
      }
      f.a.final.checks[key].status = 'PASS'
    }
  })
}
