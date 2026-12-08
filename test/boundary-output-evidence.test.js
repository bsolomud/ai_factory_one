import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import YAML from 'yaml'
import { guard } from '../src/guard.js'
import { classifyProbeCommand } from '../src/probes.js'
import { changedFiles, validateProfile } from '../src/profile.js'
import { proofStamp } from '../src/scan.js'
import { newState, writeState } from '../src/state.js'
import { programOption, stampedPaths, validators } from '../src/validators.js'
import { cli, completeArtifact, installProfile, sandbox, standardRepo, STANDARD_PROFILE } from './helpers.js'

// Five defects, each reproduced against the code before it was fixed:
// the write boundary could not see a deletion; a loud passing command was
// blocked as a timeout; a "read-only" evidence row could run a program; a
// proof ledger did not expire for a file the boundary gained by amendment; and
// a generated file could only be forbidden, never rebuilt.

const PROFILE = YAML.parse(`
commands:
  lint_changed: "./lint.sh {changed_files}"
  test_targeted: "./run_tests.sh {targeted_specs}"
test_layout: { "src/**": "tests/" }
no_touch: ["locked/**"]
`)

function ctxFor({ root, repoDir, output = 'artifacts/02-plan.md', profile = PROFILE, state }) {
  return {
    runDir: path.join(root, 'run'),
    repoDir,
    profile,
    state: state || newState({ runId: 'T-1', repo: 'r', stage: 'X' }),
    stageDef: { output },
    stageName: 'X',
    config: { stages: { CONTEXT: { output: 'artifacts/01-context.md' }, PLAN: { output: 'artifacts/02-plan.md' } } }
  }
}

const plan = (ctx, sections) => completeArtifact(ctx.runDir, 'artifacts/02-plan.md', 'T-1', 'PLAN', sections)

// ── 1. The write boundary and files that are gone ────────────────────────────

test('git_clean_within: deleting a no_touch file or one outside the plan blocks, committed or not', () => {
  const { root } = sandbox()
  const repo = standardRepo(root, 'del-tree')
  const ctx = ctxFor({ root, repoDir: repo.dir })
  plan(ctx, { 'Affected files': '- `src/app.sh`' })
  repo.write('src/app.sh', 'echo changed\n')
  fs.rmSync(path.join(repo.dir, 'locked/keep.txt'))
  fs.rmSync(path.join(repo.dir, 'src/util.sh'))
  const result = validators.git_clean_within(ctx)
  assert.equal(result.ok, false)
  assert.match(result.reasons.find(r => r.includes('locked/keep.txt')), /no_touch/)
  assert.match(result.reasons.find(r => r.includes('src/util.sh')), /outside the approved plan/)
  assert.ok(!result.reasons.some(r => r.includes('src/app.sh')), 'the planned file is allowed')

  // The same, committed on the run's branch.
  const { root: root2 } = sandbox()
  const repo2 = standardRepo(root2, 'del-commit')
  repo2.git('checkout', '-qb', 'feat')
  const ctx2 = ctxFor({ root: root2, repoDir: repo2.dir })
  plan(ctx2, { 'Affected files': '- `src/app.sh`' })
  repo2.git('rm', '-q', 'locked/keep.txt')
  repo2.git('commit', '-qm', 'remove the locked file')
  assert.match(validators.git_clean_within(ctx2).reasons.join(' '), /locked\/keep\.txt.*no_touch/)
})

test('git_clean_within: a move reports the path it left, and a deletion the plan names is allowed', () => {
  const { root } = sandbox()
  const repo = standardRepo(root, 'move')
  repo.git('checkout', '-qb', 'feat')
  const ctx = ctxFor({ root, repoDir: repo.dir })
  plan(ctx, { 'Affected files': '- `src/helper.sh` (new)' })
  repo.git('mv', 'src/util.sh', 'src/helper.sh')
  repo.git('commit', '-qm', 'move util to helper')
  const moved = validators.git_clean_within(ctx)
  assert.equal(moved.ok, false, 'the plan named only where the file landed')
  assert.match(moved.reasons.join(' '), /src\/util\.sh.*outside the approved plan/)
  assert.ok(!moved.reasons.some(r => r.includes('src/helper.sh')))

  plan(ctx, { 'Affected files': '- `src/helper.sh` (new)\n- `src/util.sh`' })
  assert.equal(validators.git_clean_within({ ...ctx, _memo: undefined }).ok, true, 'both ends of the move are in the plan')
})

test('changedFiles: commands are still never handed a deleted path', () => {
  const { root } = sandbox()
  const repo = standardRepo(root, 'del-lint')
  fs.rmSync(path.join(repo.dir, 'src/util.sh'))
  repo.write('src/app.sh', 'echo changed\n')
  assert.deepEqual(changedFiles(repo.dir, 'master'), ['src/app.sh'])
  assert.deepEqual(changedFiles(repo.dir, 'master', { includeDeleted: true }).sort(), ['src/app.sh', 'src/util.sh'])
  assert.equal(validators.profile_command(ctxFor({ root, repoDir: repo.dir }), 'lint_changed').ok, true)
})

// ── 2. A command that prints a lot ───────────────────────────────────────────

const LOUD = 'head -c 1500000 /dev/zero | tr "\\0" x; echo'

test('profile_command: a passing command that prints more than 1 MiB passes', () => {
  const { root } = sandbox()
  const repo = standardRepo(root, 'loud-pass')
  repo.write('src/app.sh', 'echo changed\n')
  const profile = { commands: { lint_changed: `${LOUD}; echo {changed_files}` } }
  assert.equal(validators.profile_command(ctxFor({ root, repoDir: repo.dir, profile }), 'lint_changed').ok, true)
})

test('profile_command: a loud failure is a failure with its exit code and its last lines, not a timeout', () => {
  const { root } = sandbox()
  const repo = standardRepo(root, 'loud-fail')
  repo.write('src/app.sh', 'echo changed\n')
  const profile = { commands: { lint_changed: `${LOUD}; echo THE-REAL-ERROR {changed_files}; exit 3` } }
  const result = validators.profile_command(ctxFor({ root, repoDir: repo.dir, profile }), 'lint_changed')
  assert.equal(result.ok, false)
  assert.match(result.reasons[0], /^command failed \(exit 3\)/)
  assert.match(result.reasons[0], /THE-REAL-ERROR/)
  assert.doesNotMatch(result.reasons[0], /TIMED OUT/)
})

test('doctor --env: a loud passing environment check passes', () => {
  const { root, home } = sandbox()
  const repo = standardRepo(root, 'loud-env')
  installProfile(home, 'example.com-test-loud-env', STANDARD_PROFILE.replace('post_change_hooks: []', `post_change_hooks: []\n  env_checks:\n    - { name: loud, run: '${LOUD}' }`))
  const report = cli(['doctor', '--env'], { home, cwd: repo.dir })
  assert.equal(report.verdict, 'OK')
  assert.equal(report.checks[0].status, 'pass')
})

// ── 3. Evidence rows that would run a program ────────────────────────────────

test('evidence_verified: a search option that runs a program is refused and never executed', () => {
  const { root } = sandbox()
  const repo = standardRepo(root, 'evidence-run')
  const marker = path.join(root, 'RAN')
  repo.write('run.sh', `#!/bin/sh\ntouch ${marker}\n`)
  const ctx = ctxFor({ root, repoDir: repo.dir })
  const row = cmd => plan(ctx, { Coupling: `| Subject | Evidence command | Hits | Disposition |\n|---|---|---|---|\n| writers | \`${cmd}\` | 0 | safe because nothing else writes it |` })

  for (const cmd of ['git grep -O./run.sh app-v1', 'git grep -nO./run.sh app-v1', 'git grep --open-files-in-pager=./run.sh app-v1', 'rg --pre ./run.sh app-v1', 'rg --pre=./run.sh app-v1']) {
    row(cmd)
    const result = validators.evidence_verified(ctx, 'Coupling')
    assert.equal(result.ok, false, cmd)
    assert.match(result.reasons[0], /makes the search run a program.*It was not run/, cmd)
    assert.equal(fs.existsSync(marker), false, `${cmd} must not execute`)
  }

  // The same letters as a pattern or a path are not an option.
  row('git grep -n -e -Oops -- src')
  assert.equal(validators.evidence_verified(ctx, 'Coupling').ok, true, 'a value after -e is a pattern')
})

test('programOption: reads options the way the tools do', () => {
  const opt = cmd => programOption(cmd.split(' '))
  assert.equal(opt('git grep -n foo'), null)
  assert.equal(opt('git grep -nE a|b -- app lib'), null)
  assert.equal(opt('git grep -Oless foo'), '-O')
  assert.equal(opt('git grep -cO foo'), '-O')
  assert.equal(opt('git grep --open-files-in-pager foo'), '--open-files-in-pager')
  assert.equal(opt('git grep -eOPEN'), null, 'the rest of a cluster after -e is its pattern')
  assert.equal(opt('git grep foo -- -O'), null, 'after -- everything is a path')
  assert.equal(opt('rg -n foo'), null)
  assert.equal(opt('rg --hostname-bin x foo'), '--hostname-bin')
  assert.equal(opt('rg -e --pre foo'), null, 'a value after -e is a pattern')
  assert.equal(opt('grep -rn foo app'), null)
})

test('probes: a search that runs a program, or an inspection that writes a file, is not a probe', () => {
  assert.equal(classifyProbeCommand('git grep -n default_scope -- app'), 'coupling')
  assert.equal(classifyProbeCommand('git grep -Oless default_scope'), null)
  assert.equal(classifyProbeCommand('rg --pre ./x default_scope'), null)
  assert.equal(classifyProbeCommand('git diff --stat master'), 'inspect')
  assert.equal(classifyProbeCommand('git diff --output=app/x.rb master'), null)
})

// ── 4. The proof ledger and files the boundary gained later ──────────────────

const AC_ONE = '| # | Now | After this ships | How to check |\n|---|---|---|---|\n| 1 | old greeting | new greeting | app_test |'

test('ac_proofs: the ledger expires when a file added by amend-boundary changes', () => {
  const { root } = sandbox()
  const repo = standardRepo(root, 'stamp-amended')
  const ctx = ctxFor({ root, repoDir: repo.dir, output: 'artifacts/04-test-report.md' })
  completeArtifact(ctx.runDir, 'artifacts/01-context.md', 'T-1', 'CONTEXT', { 'Acceptance criteria': AC_ONE, 'Criteria population': '| # | Population |\n|---|---|\n| 1 | both |' })
  const planSections = { 'Affected files': '- `src/app.sh`', Amendments: '- boundary: `src/util.sh` — the fix needed the helper (IMPLEMENT, 2026-01-01)\n- Decision changed: was "a" → now "b" in `src/app.sh` and `tests/app_test.sh`' }
  plan(ctx, planSections)
  const body = fs.readFileSync(path.join(ctx.runDir, 'artifacts/02-plan.md'), 'utf8')
  assert.deepEqual(stampedPaths(body), ['src/app.sh', 'src/util.sh'], 'approved files and boundary amendments — not every path an amendment mentions')

  const report = stamp => completeArtifact(ctx.runDir, 'artifacts/04-test-report.md', 'T-1', 'TEST', { Deferred: 'None.' },
    `proofs:\n  - { ac: 1, test: 'tests/app_test.sh:1', mutation: 'reverted the helper call' }\nproof_stamp: ${stamp}`)
  report(proofStamp(repo.dir, stampedPaths(body)))
  assert.equal(validators.ac_proofs(ctx).ok, true, 'a freshly stamped ledger passes')

  repo.write('src/util.sh', 'echo util-rewritten-after-the-proof\n')
  const stale = validators.ac_proofs(ctx)
  assert.equal(stale.ok, false)
  assert.match(stale.reasons[0], /STALE/)

  // A stamp over the approved files alone no longer describes the code under test.
  report(proofStamp(repo.dir, ['src/app.sh']))
  assert.match(validators.ac_proofs(ctx).reasons[0], /STALE/)
})

test('proof-stamp: covers what amend-boundary added', () => {
  const { root, home } = sandbox()
  const repo = standardRepo(root, 'stamp-cli')
  const slug = 'example.com-test-stamp-cli'
  installProfile(home, slug, STANDARD_PROFILE)
  const run = args => cli(args, { home, cwd: repo.dir })
  const runDir = path.join(home, 'repos', slug, 'runs', 'S-1')
  run(['new-run', 'S-1'])
  completeArtifact(runDir, 'artifacts/02-plan.md', 'S-1', 'PLAN', { 'Affected files': '- `src/app.sh`' })
  assert.deepEqual(run(['proof-stamp']).covers, ['src/app.sh'])
  const state = JSON.parse(fs.readFileSync(path.join(runDir, 'state.json'), 'utf8'))
  writeState(runDir, { ...state, stage: 'IMPLEMENT' })
  assert.equal(run(['amend-boundary', 'src/util.sh', '--reason', 'the fix needed the helper']).verdict, 'OK')
  const stamped = run(['proof-stamp'])
  assert.deepEqual(stamped.covers, ['src/app.sh', 'src/util.sh'])
  assert.equal(stamped.proof_stamp, proofStamp(repo.dir, ['src/app.sh', 'src/util.sh']))
})

// ── 5. Generated files ───────────────────────────────────────────────────────

const GENERATED = { ...PROFILE, generated: [{ path: 'locked/keep.txt', from: 'src/defs/**' }] }

test('git_clean_within: a generated file may change with one of its inputs, planned or not, no_touch or not', () => {
  const { root } = sandbox()
  const repo = standardRepo(root, 'gen-ok')
  const ctx = ctxFor({ root, repoDir: repo.dir, profile: GENERATED })
  plan(ctx, { 'Affected files': '- `src/defs/one.def` (new)' })
  repo.write('src/defs/one.def', 'a new definition\n')
  repo.write('locked/keep.txt', 'rebuilt from the definitions\n')
  assert.equal(validators.git_clean_within(ctx).ok, true)
})

test('git_clean_within: a generated file that changes with none of its inputs is still a no_touch violation', () => {
  const { root } = sandbox()
  const repo = standardRepo(root, 'gen-alone')
  const ctx = ctxFor({ root, repoDir: repo.dir, profile: GENERATED })
  plan(ctx, { 'Affected files': '- `src/app.sh`' })
  repo.write('src/app.sh', 'echo changed\n')
  repo.write('locked/keep.txt', 'edited by hand\n')
  const result = validators.git_clean_within(ctx)
  assert.equal(result.ok, false)
  assert.match(result.reasons[0], /locked\/keep\.txt.*no_touch.*generated from src\/defs\/\*\*.*not a rebuild/)
})

test('git_clean_within: an input that was lying around before the run does not unlock the generated file', () => {
  const { root } = sandbox()
  const repo = standardRepo(root, 'gen-ambient')
  repo.write('src/defs/stray.def', 'the developer\'s own scratch\n')
  const state = newState({ runId: 'T-1', repo: 'r', stage: 'X', baselineUntracked: ['src/defs/stray.def'] })
  const ctx = ctxFor({ root, repoDir: repo.dir, profile: GENERATED, state })
  plan(ctx, { 'Affected files': '- `src/app.sh`' })
  repo.write('locked/keep.txt', 'edited by hand\n')
  assert.match(validators.git_clean_within(ctx).reasons.join(' '), /locked\/keep\.txt.*no_touch/)
})

test('generated: the write hook still refuses a hand edit, and doctor names a malformed rule', () => {
  const { root, home } = sandbox()
  process.env.AI_FACTORY_HOME = home
  const repo = standardRepo(root, 'gen-guard')
  const slug = 'example.com-test-gen-guard'
  installProfile(home, slug, `${STANDARD_PROFILE}generated:\n  - { path: "locked/keep.txt", from: ["src/defs/**"] }\n`)
  const runDir = path.join(home, 'repos', slug, 'runs', 'G-1')
  writeState(runDir, newState({ runId: 'G-1', repo: slug, stage: 'IMPLEMENT' }))
  fs.mkdirSync(path.join(home, 'active-sessions'), { recursive: true })
  fs.writeFileSync(path.join(home, 'active-sessions', 'sess-gen'), 'x\n')
  const verdict = guard('write', { cwd: repo.dir, session_id: 'sess-gen', tool_input: { file_path: 'locked/keep.txt' } })
  assert.equal(verdict.decision, 'deny')
  assert.match(verdict.message, /no_touch/)

  const ok = validateProfile({ commands: {}, conventions: { base_branch: 'main' }, generated: [{ path: 'a.lock', from: ['defs/**'] }, { path: 'b.lock', from: 'defs/**' }] })
  assert.deepEqual(ok.errors, [])
  for (const bad of ['nope', [{ path: 'a.lock' }], [{ from: 'defs/**' }], [{ path: 'a.lock', from: [] }]]) {
    assert.match(validateProfile({ commands: {}, generated: bad }).errors.join(' '), /'generated' must be a list of \{ path, from \}/)
  }
})
