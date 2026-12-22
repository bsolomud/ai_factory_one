import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { guard, main } from '../src/guard.js'
import { newState, writeState } from '../src/state.js'
import { installProfile, PACKAGE_ROOT, sandbox, standardRepo, STANDARD_PROFILE } from './helpers.js'

// The default session used by the enforcement tests. Enforcement is opt-in per
// session, so these tests simulate a session that already engaged /pipeline.
const SESSION = 'sess-9'

// guard() is pure over (mode, hook-input, disk); AI_FACTORY_HOME points it at the sandbox.
function setup({ stage = 'PLAN', gates = [], engaged = true } = {}) {
  const { root, home } = sandbox()
  process.env.AI_FACTORY_HOME = home
  const repo = standardRepo(root, 'g-repo')
  const slug = 'example.com-test-g-repo'
  installProfile(home, slug, STANDARD_PROFILE)
  const runDir = path.join(home, 'repos', slug, 'runs', 'T-9')
  const state = newState({ runId: 'T-9', repo: slug, stage })
  state.gates = gates
  writeState(runDir, state)
  if (engaged) {
    fs.mkdirSync(path.join(home, 'active-sessions'), { recursive: true })
    fs.writeFileSync(path.join(home, 'active-sessions', SESSION), 'x\n')
  }
  return { repo, runDir, home }
}

const bash = (repo, command) => guard('bash', { cwd: repo.dir, session_id: SESSION, tool_input: { command } })
const write = (repo, file_path) => guard('write', { cwd: repo.dir, session_id: SESSION, tool_input: { file_path } })
const bashAs = (repo, session_id, command) => guard('bash', { cwd: repo.dir, session_id, tool_input: { command } })

test('fail open: not a git repo / no profile / no active run / broken stdin', () => {
  const { root, home } = sandbox()
  process.env.AI_FACTORY_HOME = home
  assert.equal(guard('bash', { cwd: root, tool_input: { command: 'git push' } }).decision, 'allow', 'not a repo')

  const repo = standardRepo(root, 'plain-repo')
  assert.equal(bash(repo, 'git push').decision, 'allow', 'no profile → normal Claude usage untouched')

  installProfile(home, 'example.com-test-plain-repo', STANDARD_PROFILE)
  assert.equal(bash(repo, 'git push').decision, 'allow', 'profile but no active run → allow')

  const result = main(['bash'], '{{{not json')
  assert.equal(result.exitCode, 0, 'unparseable hook input → fail open')
})

test('pipeline approve is allowed (chat-confirmed contract lives in the skill, audited in events)', () => {
  const { repo } = setup({ stage: 'IMPLEMENT' })
  const result = bash(repo, 'cd x && ~/.ai_factory_one/bin/pipeline approve --note "confirmed in chat"')
  assert.equal(result.decision, 'allow')
})

test('git push denied before PR gate, allowed after', () => {
  const { repo } = setup({ stage: 'IMPLEMENT' })
  const denied = bash(repo, 'git push origin HEAD')
  assert.equal(denied.decision, 'deny')
  assert.match(denied.message, /PR-stage gate/)

  const { repo: repo2 } = setup({ stage: 'PR', gates: [{ stage: 'PR', approved: true, by: 'human', at: 'x', note: '' }] })
  assert.equal(bash(repo2, 'git push origin HEAD').decision, 'allow')

  const { repo: repo3 } = setup({ stage: 'CI' })
  assert.equal(bash(repo3, 'git push').decision, 'allow', 'CI loop pushes approved fixes')
})

// Two pilot runs: the guard judged text, not git calls — a read-only grep
// for the words was blocked, and so was a deploy push from another worktree.
test('git push/commit: only real git calls on the run’s branch are judged', () => {
  const { repo, home, runDir } = setup({ stage: 'IMPLEMENT' })
  assert.equal(bash(repo, 'grep -rn "git push" src').decision, 'allow', 'a search for the words is not a push')
  assert.equal(bash(repo, "git grep -n 'git push origin' -- . | head").decision, 'allow')
  assert.equal(bash(repo, 'echo "then git push" && git status').decision, 'allow')
  assert.equal(bash(repo, 'git log --grep=push').decision, 'allow')
  assert.equal(bash(repo, 'git status && GIT_TRACE=1 git push origin HEAD').decision, 'deny', 'a push after && is still a push')
  assert.equal(bash(repo, 'cd x && git -C . push').decision, 'deny')

  // The run records its own worktree and branch: a push from an unrelated tree
  // on another branch is not this run's business.
  const slug = 'example.com-test-g-repo'
  const wt = path.join(home, 'worktrees', slug, 'T-9')
  const other = path.join(home, 'deploy-tree')
  repo.git('worktree', 'add', '-qb', 'T-9', wt, 'master')
  repo.git('worktree', 'add', '-qb', 'deploy', other, 'master')
  writeState(runDir, { ...newState({ runId: 'T-9', repo: slug, stage: 'IMPLEMENT', worktree: wt, branch: 'T-9' }) })
  const at = (cwd, command) => guard('bash', { cwd, session_id: SESSION, tool_input: { command } }).decision
  assert.equal(at(other, 'git push origin deploy'), 'allow', 'another tree, another branch')
  assert.equal(at(other, 'git push origin T-9'), 'deny', 'naming the run\'s branch reaches it from anywhere')
  assert.equal(at(other, 'git push origin HEAD:refs/heads/T-9'), 'deny')
  assert.equal(at(wt, 'git push'), 'deny', 'in the run\'s tree')
  assert.equal(at(other, `git -C ${wt} push`), 'deny', 'naming the run\'s tree')
})

test('git commit only in implementation stages', () => {
  const { repo } = setup({ stage: 'PLAN' })
  assert.equal(bash(repo, 'git commit -m x').decision, 'deny')
  const { repo: repo2 } = setup({ stage: 'IMPLEMENT' })
  assert.equal(bash(repo2, 'git commit -m x').decision, 'allow')
  assert.equal(bash(repo2, 'git status').decision, 'allow', 'unrelated commands untouched')
})

test('writes: state files always denied; repo writes stage-dependent; no_touch absolute', () => {
  const { repo, runDir } = setup({ stage: 'PLAN' })
  assert.match(guard('write', { cwd: repo.dir, session_id: SESSION, tool_input: { file_path: path.join(runDir, 'state.json') } }).message, /CLI/)
  assert.equal(guard('write', { cwd: repo.dir, session_id: SESSION, tool_input: { file_path: path.join(runDir, 'artifacts/02-plan.md') } }).decision, 'allow', 'artifacts are the stage output')
  assert.match(write(repo, 'src/app.sh').message, /not allowed during the PLAN stage/)

  const { repo: repo2 } = setup({ stage: 'IMPLEMENT' })
  assert.equal(write(repo2, 'src/app.sh').decision, 'allow')
  assert.match(write(repo2, 'locked/keep.txt').message, /no_touch/)
})

test('two active runs: enforcement follows the checked-out branch, never an arbitrary run', () => {
  const { repo, home } = setup({ stage: 'PLAN' }) // run T-9, no branch recorded
  const slug = 'example.com-test-g-repo'
  // A second run, actively coding on its own branch.
  const runDir2 = path.join(home, 'repos', slug, 'runs', 'T-10')
  const state2 = newState({ runId: 'T-10', repo: slug, stage: 'IMPLEMENT', branch: 'T-10' })
  writeState(runDir2, state2)

  // On T-10's branch → T-10's IMPLEMENT rules apply: commit allowed.
  repo.git('checkout', '-qb', 'T-10')
  assert.equal(bash(repo, 'git commit -m x').decision, 'allow', 'branch matches the IMPLEMENT run')
  assert.equal(bash(repo, 'git push').decision, 'deny', 'still pre-PR for the matched run')

  // On a branch no run recorded (T-9 never recorded one) → ambiguous → fail open.
  repo.git('checkout', '-q', 'master')
  assert.equal(bash(repo, 'git commit -m x').decision, 'allow', 'no single matching run → fail open')

  // Single active run stays enforced without any branch matching.
  writeState(runDir2, { ...state2, stage: 'DONE' })
  assert.equal(bash(repo, 'git commit -m x').decision, 'deny', 'one active run (PLAN) → its rules apply')
})

test('two active runs with worktrees: enforcement keys to the tree, from any cwd', () => {
  const { repo, home } = setup({ stage: 'PLAN' }) // run T-9
  const slug = 'example.com-test-g-repo'
  const wtA = path.join(home, 'worktrees', slug, 'T-9')
  const wtB = path.join(home, 'worktrees', slug, 'T-10')
  repo.git('worktree', 'add', '--detach', wtA, 'master')
  repo.git('worktree', 'add', '--detach', wtB, 'master')
  const stateA = newState({ runId: 'T-9', repo: slug, stage: 'PLAN', worktree: wtA })
  writeState(path.join(home, 'repos', slug, 'runs', 'T-9'), stateA)
  const stateB = newState({ runId: 'T-10', repo: slug, stage: 'IMPLEMENT', worktree: wtB })
  writeState(path.join(home, 'repos', slug, 'runs', 'T-10'), stateB)

  // cwd inside a worktree resolves ITS run — before any branch exists.
  assert.equal(guard('write', { cwd: wtB, session_id: SESSION, tool_input: { file_path: 'src/app.sh' } }).decision, 'allow', 'IMPLEMENT run writes in its tree')
  assert.match(guard('write', { cwd: wtA, session_id: SESSION, tool_input: { file_path: 'src/app.sh' } }).message, /PLAN stage/, 'PLAN run cannot write in its tree')
  assert.equal(guard('bash', { cwd: wtB, session_id: SESSION, tool_input: { command: 'git commit -m x' } }).decision, 'allow')
  assert.equal(guard('bash', { cwd: wtA, session_id: SESSION, tool_input: { command: 'git commit -m x' } }).decision, 'deny')

  // Cross-tree writes: judged by the tree the path LANDS in, not the session cwd
  // (the clone's cwd is ambiguous here — two active runs, no branch match).
  const fromClone = file_path => guard('write', { cwd: repo.dir, session_id: SESSION, tool_input: { file_path } })
  assert.equal(fromClone(path.join(wtB, 'src/app.sh')).decision, 'allow', 'write landing in the IMPLEMENT tree')
  assert.match(fromClone(path.join(wtA, 'src/app.sh')).message, /PLAN stage/, 'write landing in the PLAN tree')
  assert.match(fromClone(path.join(wtB, 'locked/keep.txt')).message, /no_touch/, 'no_touch holds inside a worktree')
  assert.equal(fromClone('src/app.sh').decision, 'allow', 'write into the ambiguous clone itself → fail open, never guess')
})

// A pilot run: agents ran the suite in the main checkout because each
// Bash call starts in the session's directory, not the handoff's workdir.
test('every active run has a worktree: checks and git changes from the main checkout are denied', () => {
  const { repo, home } = setup({ stage: 'IMPLEMENT' }) // run T-9
  const slug = 'example.com-test-g-repo'
  const wtA = path.join(home, 'worktrees', slug, 'T-9')
  const wtB = path.join(home, 'worktrees', slug, 'T-10')
  repo.git('worktree', 'add', '--detach', wtA, 'master')
  repo.git('worktree', 'add', '--detach', wtB, 'master')
  writeState(path.join(home, 'repos', slug, 'runs', 'T-9'), newState({ runId: 'T-9', repo: slug, stage: 'IMPLEMENT', worktree: wtA }))
  const fromClone = command => guard('bash', { cwd: repo.dir, session_id: SESSION, tool_input: { command } })

  // One run, one tree: the denial names the exact prefix to use.
  const denied = fromClone('./run_tests.sh tests/app_test.sh')
  assert.equal(denied.decision, 'deny', 'profile test command in the main checkout')
  assert.match(denied.message, new RegExp(`cd ${wtA} && \\./run_tests\\.sh`), 'names the cd prefix')
  assert.equal(fromClone('FOO=1 lint.sh src/app.sh').decision, 'deny', 'env assignment and bare basename still match the profile command')
  assert.equal(fromClone('git add -A').decision, 'deny', 'tree-changing git verb')
  assert.equal(fromClone('git -c core.x=y commit -m x').decision, 'deny', 'verb found past global options')
  assert.equal(fromClone('git status && git log -1').decision, 'allow', 'git reads stay free')
  assert.equal(fromClone('grep -rn add src').decision, 'allow', 'not a check, not git')
  assert.equal(fromClone('~/.ai_factory_one/bin/pipeline status').decision, 'allow', 'the CLI is not a repo check')
  // env_checks hold bare shell probes (`test -s …`); `test` must not become a check signature.
  installProfile(home, slug, STANDARD_PROFILE.replace('post_change_hooks: []', 'post_change_hooks: []\n  env_checks: "test -s src/app.sh"'))
  assert.equal(fromClone('test -s locked/keep.txt && echo ok').decision, 'allow', 'shell test is not a profile check')
  assert.equal(fromClone('./run_tests.sh tests/app_test.sh').decision, 'deny', 'real checks still caught with env_checks present')
  assert.equal(fromClone(`cd ${wtA} && ./run_tests.sh tests/app_test.sh`).decision, 'allow', 'cd into the run tree')
  assert.equal(fromClone(`git -C ${wtA} commit -m x`).decision, 'allow', 'git -C the run tree')
  assert.equal(guard('bash', { cwd: wtA, session_id: SESSION, tool_input: { command: './run_tests.sh tests/app_test.sh' } }).decision, 'allow', 'cwd already in the tree')

  // Two runs, both in worktrees: still denied, the message lists both trees.
  writeState(path.join(home, 'repos', slug, 'runs', 'T-10'), newState({ runId: 'T-10', repo: slug, stage: 'IMPLEMENT', worktree: wtB }))
  const both = fromClone('./lint.sh src/app.sh')
  assert.equal(both.decision, 'deny', 'ambiguous run, but no run lives in the main checkout')
  assert.ok(both.message.includes(wtA) && both.message.includes(wtB), 'lists every run tree')
  assert.equal(fromClone(`cd ${wtB} && ./lint.sh src/app.sh`).decision, 'allow', 'either run tree passes')

  // A run working in the main checkout itself makes it a legitimate place again.
  writeState(path.join(home, 'repos', slug, 'runs', 'T-11'), newState({ runId: 'T-11', repo: slug, stage: 'IMPLEMENT' }))
  assert.notEqual(fromClone('./lint.sh src/app.sh').message ?? '', denied.message, 'no stray-tree denial when a run lives here')
  assert.equal(fromClone('./lint.sh src/app.sh').decision, 'allow')
})

// A deploy of a finished run: its branch is merged in a temporary worktree of
// the same repo while another run is active. Refused twice — from the finished
// run's own tree, and with `cd <temporary tree>` in front.
test('stray-tree rule is about the main checkout only: other worktrees of the repo are free', () => {
  const { repo, home } = setup({ stage: 'IMPLEMENT' }) // run T-9, active
  const slug = 'example.com-test-g-repo'
  const wtActive = path.join(home, 'worktrees', slug, 'T-9')
  const wtDone = path.join(home, 'worktrees', slug, 'T-8')
  const lane = path.join(home, 'lane-tree')
  for (const wt of [wtActive, wtDone, lane]) repo.git('worktree', 'add', '--detach', wt, 'master')
  writeState(path.join(home, 'repos', slug, 'runs', 'T-9'), newState({ runId: 'T-9', repo: slug, stage: 'IMPLEMENT', worktree: wtActive }))
  writeState(path.join(home, 'repos', slug, 'runs', 'T-8'), newState({ runId: 'T-8', repo: slug, stage: 'DONE', worktree: wtDone }))
  const from = (cwd, command) => guard('bash', { cwd, session_id: SESSION, tool_input: { command } }).decision

  assert.equal(from(wtDone, 'git merge --no-commit --no-ff master'), 'allow', 'shell in a finished run\'s tree')
  assert.equal(from(wtDone, `cd ${lane} || exit 1\ngit merge --no-commit --no-ff master`), 'allow', 'cd into a third worktree')
  assert.equal(from(repo.dir, `cd ${lane} && git merge --no-commit --no-ff master && ./run_tests.sh`), 'allow', 'from the main checkout, cd first')
  assert.equal(from(repo.dir, `git -C ${lane} merge --no-ff master`), 'allow', 'git -C a third worktree')
  assert.equal(from(lane, './run_tests.sh tests/app_test.sh'), 'allow', 'profile check in a third worktree')
  assert.equal(from(repo.dir, 'cd "$LANE" && git merge master'), 'allow', 'unreadable target is never guessed')
  // The rule itself still holds where it was meant to.
  assert.equal(from(repo.dir, 'git merge --no-ff master'), 'deny', 'main checkout, no cd')
  assert.equal(from(lane, `cd ${repo.dir} && git add -A`), 'deny', 'cd back into the main checkout')
  assert.equal(from(lane, `git -C ${repo.dir} commit -m x`), 'deny', 'git -C the main checkout')
  assert.equal(from(repo.dir, 'cd src && git add -A'), 'deny', 'a subdirectory of the main checkout')
})

test('stray-tree rule never fires outside an engaged session', () => {
  const { repo, home } = setup({ stage: 'IMPLEMENT', engaged: false })
  const slug = 'example.com-test-g-repo'
  const wt = path.join(home, 'worktrees', slug, 'T-9')
  repo.git('worktree', 'add', '--detach', wt, 'master')
  writeState(path.join(home, 'repos', slug, 'runs', 'T-9'), newState({ runId: 'T-9', repo: slug, stage: 'IMPLEMENT', worktree: wt }))
  assert.equal(guard('bash', { cwd: repo.dir, session_id: SESSION, tool_input: { command: 'git commit -m x' } }).decision, 'allow')
})

// --- opt-in: pipeline never enforces unless THIS session ran /pipeline ---

test('active run does NOT enforce in a session that never ran /pipeline', () => {
  const { repo } = setup({ stage: 'IMPLEMENT', engaged: false })
  // All of these would be denied in an engaged session; here they must pass.
  assert.equal(bashAs(repo, 'other-session', 'git push').decision, 'allow', 'push allowed — not engaged')
  assert.equal(bashAs(repo, 'other-session', 'git commit -m x').decision, 'allow', 'commit allowed — not engaged')
  assert.equal(guard('write', { cwd: repo.dir, session_id: 'other-session', tool_input: { file_path: 'src/app.sh' } }).decision, 'allow')
  // and with NO session_id at all → still fail open
  assert.equal(guard('bash', { cwd: repo.dir, tool_input: { command: 'git push' } }).decision, 'allow', 'missing session id → fail open')
})

test('mark: a /pipeline prompt engages the session; ordinary prompts do not', () => {
  const { repo } = setup({ stage: 'IMPLEMENT', engaged: false })
  guard('mark', { session_id: 'S1', prompt: 'please fix the bug in foo.rb' })
  assert.equal(bashAs(repo, 'S1', 'git push').decision, 'allow', 'ordinary prompt does not engage')
  guard('mark', { session_id: 'S1', prompt: '/pipeline work' })
  const denied = bashAs(repo, 'S1', 'git push')
  assert.equal(denied.decision, 'deny', 'now engaged → enforced')
  assert.match(denied.message, /PR-stage gate/)
})

test('unmark: session end clears enforcement', () => {
  const { repo } = setup({ stage: 'IMPLEMENT', engaged: false })
  guard('mark', { session_id: 'S2', prompt: '/pipeline start ABC-1' })
  assert.equal(bashAs(repo, 'S2', 'git push').decision, 'deny', 'engaged → enforced')
  guard('unmark', { session_id: 'S2' })
  assert.equal(bashAs(repo, 'S2', 'git push').decision, 'allow', 'ended → no longer enforced')
})

test('guard entry never hangs: stdin without EOF exits fail-open within its deadline', async () => {
  const { home } = sandbox()
  const bin = path.join(PACKAGE_ROOT, 'bin', 'guard')
  const child = spawn('node', [bin, 'mark'], { env: { ...process.env, AI_FACTORY_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stdin.write('{"session_id":"s1","prompt":"/pipeline wo') // partial payload, EOF never sent
  const code = await new Promise((resolve, reject) => {
    const killer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('guard hung past its 2s stdin deadline — this freezes Claude sessions')) }, 5000)
    child.on('exit', c => { clearTimeout(killer); resolve(c) })
  })
  assert.equal(code, 0, 'partial input → fail open, exit 0')
})

test('mark/unmark fail open on missing or malformed session ids', () => {
  setup({ engaged: false })
  assert.equal(guard('mark', { prompt: '/pipeline work' }).decision, 'allow', 'no session id → no crash')
  assert.equal(guard('mark', { session_id: '../evil', prompt: '/pipeline work' }).decision, 'allow', 'path-traversal id rejected, not written')
  assert.equal(guard('unmark', {}).decision, 'allow')
})

test('observe: mcp and skill invocations recorded to the resolved run; never denies', () => {
  const { repo, runDir } = setup({ stage: 'PLAN' })
  const obs = (tool_name, tool_input = {}) =>
    guard('observe', { cwd: repo.dir, session_id: SESSION, tool_name, tool_input })

  assert.equal(obs('mcp__somegraph__search_graph').decision, 'allow')
  assert.equal(obs('Skill', { skill: 'code-review' }).decision, 'allow')
  assert.equal(obs('Skill', { skill: 'pipeline' }).decision, 'allow', 'dispatcher skill allowed but not tracked')
  assert.equal(obs('Skill', {}).decision, 'allow', 'malformed input fails open')

  const events = fs.readFileSync(path.join(runDir, 'events.jsonl'), 'utf8')
    .trim().split('\n').map(l => JSON.parse(l))
  const used = events.filter(e => e.event === 'asset_used')
  assert.equal(used.length, 2, 'only the mcp tool and the non-pipeline skill are recorded')
  assert.deepEqual(used.map(e => [e.kind, e.ref, e.stage, e.source]), [
    ['mcp', 'mcp__somegraph__search_graph', 'PLAN', 'hook'],
    ['skill', 'code-review', 'PLAN', 'hook']
  ])
})

test('observe: unengaged session and no-run repo record nothing', () => {
  const { repo, runDir } = setup({ engaged: false })
  guard('observe', { cwd: repo.dir, session_id: SESSION, tool_name: 'mcp__x__y' })
  guard('observe', { cwd: repo.dir, session_id: 'other-session', tool_name: 'mcp__x__y' })
  assert.equal(fs.existsSync(path.join(runDir, 'events.jsonl')), false, 'no ledger writes without engagement')
})
