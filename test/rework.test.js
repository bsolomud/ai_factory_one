import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { guard } from '../src/guard.js'
import { feedbackAfter, unrecordedRework } from '../src/retro.js'
import { appendEvent, newState, readState, writeState } from '../src/state.js'
import { validators } from '../src/validators.js'
import { cli, installProfile, sandbox, standardRepo, STANDARD_PROFILE } from './helpers.js'

// Two pilot PRs took every review fix after their run had closed, in plain
// sessions: no round, none of the feedback procedure's rigor, and that is
// where their later findings came from.

const at = h => new Date(Date.UTC(2026, 9, 10, h)).toISOString()

test('unrecordedRework: commits after the run passed CI, outside every feedback window', () => {
  const events = [
    { event: 'pr_opened', at: at(1) },
    { event: 'advanced', from: 'CI', to: 'SCRIBE', at: at(2) },
    { event: 'advanced', from: 'SCRIBE', to: 'DONE', at: at(3) },
    { event: 'round_opened', n: 1, source: 'pr', at: at(10) },
    { event: 'round_closed', n: 1, at: at(10) },
    { event: 'advanced', from: 'SCRIBE', to: 'DONE', at: at(14) }
  ]
  const commits = [
    { oid: 'a', at: at(1) },   // during the run: CI's own work
    { oid: 'b', at: at(5) },   // after DONE, no round: unrecorded
    { oid: 'c', at: at(12) },  // inside the round's window (triage → reopened run → DONE)
    { oid: 'd', at: at(16) }   // after it closed again: unrecorded
  ]
  assert.deepEqual(unrecordedRework(events, commits).map(c => c.oid), ['b', 'd'])
  assert.deepEqual(unrecordedRework(events.filter(e => e.from !== 'CI'), commits), [], 'a run still before its CI gate owns its commits')
})

function closedRun() {
  const { root, home } = sandbox()
  process.env.AI_FACTORY_HOME = home
  const repo = standardRepo(root, 'rw-repo')
  const slug = 'example.com-test-rw-repo'
  installProfile(home, slug, STANDARD_PROFILE)
  const branch = execFileSync('git', ['-C', repo.dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim()
  const runDir = path.join(home, 'repos', slug, 'runs', 'T-7')
  const state = newState({ runId: 'T-7', repo: slug, stage: 'DONE', branch })
  state.git.branch = branch
  writeState(runDir, state)
  return { root, home, repo, slug, runDir }
}

test('guard: a commit on a closed run\'s branch with its PR open is advised to open a feedback round — never blocked', () => {
  const { repo, runDir } = closedRun()
  const bash = command => guard('bash', { cwd: repo.dir, session_id: 'plain-session', tool_input: { command } })
  assert.equal(bash('git commit -m fix').context, undefined, 'no PR recorded: nothing to say')

  appendEvent(runDir, { event: 'pr_opened', number: 77, url: 'https://example.com/acme/app/pull/77', head: 'x' })
  const r = bash('git commit -m "address review"')
  assert.equal(r.decision, 'allow')
  assert.match(r.context, /run T-7.*PR #77.*pipeline round open pr .*--run T-7/)
  assert.equal(bash('git status').context, undefined, 'only commits and pushes')
  assert.equal(bash('grep -rn "git commit" docs').context, undefined, 'text that mentions git is not a git call')

  appendEvent(runDir, { event: 'round_opened', n: 1, source: 'pr' })
  assert.equal(bash('git push').context, undefined, 'a feedback round is open: the procedure is already engaged')
})

test('pr_body_current: a feedback round that moved the code needs the PR body re-published', () => {
  const { repo, runDir } = closedRun()
  const head = () => execFileSync('git', ['-C', repo.dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const ctx = { runDir, repoDir: repo.dir, profile: {}, state: readState(runDir), stageDef: {}, stageName: 'CI', config: {} }
  appendEvent(runDir, { event: 'pr_opened', number: 77, url: 'u', head: head() })
  appendEvent(runDir, { event: 'round_opened', n: 1, source: 'pr' })
  assert.equal(validators.pr_body_current(ctx).ok, true, 'a round that changed nothing leaves the body true')

  repo.write('src/app.sh', 'echo reworked\n'); repo.git('add', '-A'); repo.git('commit', '-qm', 'review fix')
  const v = validators.pr_body_current(ctx)
  assert.equal(v.ok, false)
  assert.match(v.reasons[0], /QA re-check list.*gh pr edit 77.*pipeline pr-opened u/)

  appendEvent(runDir, { event: 'pr_opened', number: 77, url: 'u', head: head() })
  assert.equal(validators.pr_body_current(ctx).ok, true, 're-published after the rework')
})

test('doctor: lists a closed run whose open PR moved with no feedback round', () => {
  const { root, home, repo, runDir } = closedRun()
  const t = h => new Date(Date.now() - (48 - h) * 3600e3).toISOString()
  appendEvent(runDir, { event: 'pr_opened', number: 77, url: 'u', head: 'x' })
  fs.appendFileSync(path.join(runDir, 'events.jsonl'), JSON.stringify({ event: 'advanced', from: 'CI', to: 'SCRIBE', at: t(1) }) + '\n')
  fs.writeFileSync(path.join(root, 'pr.json'), JSON.stringify({ state: 'OPEN', url: 'https://example.com/acme/app/pull/77', commits: [
    { oid: 'aaa', committedDate: t(0) }, { oid: 'bbb', committedDate: t(5) }, { oid: 'ccc', committedDate: t(6) }] }))
  const bin = path.join(root, 'gh-shim')
  fs.writeFileSync(bin, `#!/bin/sh\n[ "$1 $2" = "pr view" ] && cat '${root}/pr.json' || exit 2\n`, { mode: 0o755 })
  const d = cli(['doctor'], { home, cwd: repo.dir, env: { PIPELINE_GH: bin } })
  assert.equal(d.verdict, 'OK', 'advice, not an error')
  assert.deepEqual(d.pr_rework.map(r => [r.run, r.pr, r.commits]), [['T-7', 77, 2]])
  assert.ok(d.warnings.some(w => /pipeline round open pr --run T-7/.test(w)))
})

// Advice did not hold: a later PR's fix was committed three days before the
// round that records it was opened. So the round has to exist before the fix
// leaves the machine, and a round opened late has to account for the commits
// it missed.

const HOUR = 3600e3
const ago = h => new Date(Date.now() - h * HOUR).toISOString()

// A fake `gh` answering what the guard asks on a push.
function prShim(root, pr) {
  fs.writeFileSync(path.join(root, 'gql.json'), JSON.stringify({ data: { repository: { pullRequest: pr } } }))
  const bin = path.join(root, 'gh-pr-shim')
  fs.writeFileSync(bin, `#!/bin/sh
case "$1 $2" in
  "repo view") echo '{"nameWithOwner":"acme/app"}';;
  "api graphql") cat '${root}/gql.json';;
  *) exit 2;;
esac
`, { mode: 0o755 })
  return bin
}

const person = login => ({ login, __typename: 'User' })

test('feedbackAfter: what reviewers said after a moment — not the author, not a bot\'s chatter', () => {
  const pr = {
    author: { login: 'dev1' },
    reviewThreads: { nodes: [{ comments: { nodes: [
      { author: person('reviewer1'), createdAt: ago(10) },
      { author: person('dev1'), createdAt: ago(3) },
      { author: person('reviewer1'), createdAt: ago(2) }] } }] },
    reviews: { nodes: [
      { author: person('reviewer1'), state: 'APPROVED', body: '', submittedAt: ago(1) },
      { author: person('reviewer2'), state: 'COMMENTED', body: 'the sibling form has the same gap', submittedAt: ago(1.5) },
      { author: { login: 'review-helper[bot]', __typename: 'Bot' }, state: 'CHANGES_REQUESTED', body: '', submittedAt: ago(1.2) }] },
    comments: { nodes: [
      { author: { login: 'ci-helper[bot]', __typename: 'Bot' }, createdAt: ago(0.5) },
      { author: person('reviewer2'), createdAt: ago(0.4) }] }
  }
  assert.equal(feedbackAfter(pr, Date.now() - 5 * HOUR).length, 4, 'a reply, a review body, a bot\'s request for changes, a person\'s comment')
  assert.equal(feedbackAfter(pr, Date.now() - 11 * HOUR).length, 5)
  assert.equal(feedbackAfter(pr, Date.now()).length, 0)
})

test('guard: a push on a closed run\'s branch is held while review comments stand newer than the last round', () => {
  const { root, repo, runDir, home } = closedRun()
  appendEvent(runDir, { event: 'pr_opened', number: 77, url: 'https://example.com/acme/app/pull/77', head: 'x' })
  const pr = state => ({
    state, author: { login: 'dev1' },
    reviewThreads: { nodes: [{ comments: { nodes: [{ author: person('reviewer1'), createdAt: ago(2) }] } }] },
    reviews: { nodes: [] }, comments: { nodes: [] }
  })
  const bash = command => guard('bash', { cwd: repo.dir, session_id: 'plain-session', tool_input: { command } })
  const before = process.env.PIPELINE_GH
  try {
    process.env.PIPELINE_GH = prShim(root, pr('OPEN'))
    const held = bash('git push origin HEAD')
    assert.equal(held.decision, 'deny')
    assert.match(held.message, /run T-7.*PR #77 has 1 review comment.*pipeline round open pr .*--run T-7.*pipeline round waive .*--run T-7 --reason/s)
    assert.equal(bash('git commit -m "address review"').decision, 'allow', 'a commit is advised, never held')

    // A push that answers no comment goes through on a recorded reason.
    assert.equal(cli(['round', 'waive', '--run', 'T-7'], { home, cwd: repo.dir }).verdict, 'ERROR', 'the reason is the record')
    assert.equal(cli(['round', 'waive', '--run', 'T-7', '--reason', 'merging the base, no review fix'], { home, cwd: repo.dir }).verdict, 'OK')
    const waived = bash('git push')
    assert.equal(waived.decision, 'allow')
    assert.match(waived.context, /pipeline round open pr/, 'the advice stays')

    // A reviewer speaks again: the waiver covered what stood then, not this.
    fs.writeFileSync(path.join(root, 'gql.json'), JSON.stringify({ data: { repository: { pullRequest: {
      ...pr('OPEN'), comments: { nodes: [{ author: person('reviewer1'), createdAt: new Date(Date.now() + HOUR).toISOString() }] } } } } }))
    assert.equal(bash('git push').decision, 'deny')

    // The round opened first: the comments are being answered on the record.
    fs.writeFileSync(path.join(root, 'gql.json'), JSON.stringify({ data: { repository: { pullRequest: pr('OPEN') } } }))
    fs.appendFileSync(path.join(runDir, 'events.jsonl'), JSON.stringify({ event: 'round_opened', n: 1, source: 'pr', at: ago(1) }) + '\n')
    fs.appendFileSync(path.join(runDir, 'events.jsonl'), JSON.stringify({ event: 'round_closed', n: 1, at: ago(0.9) }) + '\n')
    assert.equal(bash('git push').decision, 'allow')
  } finally {
    if (before === undefined) delete process.env.PIPELINE_GH; else process.env.PIPELINE_GH = before
  }
})

test('guard: a merged PR or an unreachable code host never holds a push', () => {
  const { root, repo, runDir } = closedRun()
  appendEvent(runDir, { event: 'pr_opened', number: 77, url: 'u', head: 'x' })
  const bash = command => guard('bash', { cwd: repo.dir, session_id: 'plain-session', tool_input: { command } })
  const before = process.env.PIPELINE_GH
  try {
    process.env.PIPELINE_GH = prShim(root, {
      state: 'MERGED', author: { login: 'dev1' },
      reviewThreads: { nodes: [{ comments: { nodes: [{ author: person('reviewer1'), createdAt: ago(2) }] } }] },
      reviews: { nodes: [] }, comments: { nodes: [] }
    })
    const merged = bash('git push')
    assert.equal(merged.decision, 'allow')
    assert.equal(merged.context, undefined, 'nothing left to answer')

    process.env.PIPELINE_GH = path.join(root, 'no-such-gh')
    const blind = bash('git push')
    assert.equal(blind.decision, 'allow', 'fail open')
    assert.match(blind.context, /pipeline round open pr/)
  } finally {
    if (before === undefined) delete process.env.PIPELINE_GH; else process.env.PIPELINE_GH = before
  }
})

test('round: a PR round opened after its fix carries the commit as late, and closes only once it is accounted for', () => {
  const { home, repo, runDir } = closedRun()
  repo.git('checkout', '-qb', 'T-7-work')
  const state = readState(runDir)
  state.git.branch = 'T-7-work'
  state.git.base = execFileSync('git', ['-C', repo.dir, 'rev-parse', '--abbrev-ref', '@{-1}'], { encoding: 'utf8' }).trim()
  writeState(runDir, state)
  const commitAt = (when, message) => execFileSync('git', ['-C', repo.dir, 'commit', '-qm', message], { env: { ...process.env, GIT_COMMITTER_DATE: when, GIT_AUTHOR_DATE: when } })
  repo.write('src/app.sh', 'echo app-v2\n'); repo.git('add', '-A'); commitAt(ago(5), 'the change')
  fs.appendFileSync(path.join(runDir, 'events.jsonl'), JSON.stringify({ event: 'advanced', from: 'CI', to: 'SCRIBE', at: ago(4) }) + '\n')
  repo.write('src/util.sh', 'echo util-v2 review_fix\n'); repo.git('add', '-A'); commitAt(ago(2), 'address review')
  const sha = execFileSync('git', ['-C', repo.dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const run = args => cli([...args, '--run', 'T-7'], { home, cwd: repo.dir })

  const opened = run(['round', 'open', 'pr', '--ref', '77'])
  assert.equal(opened.verdict, 'OK')
  assert.deepEqual(opened.late_commits.map(c => c.oid), [sha.slice(0, 11)], 'the run\'s own commit, made before CI passed, is not late')
  assert.match(opened.next_action, /## Late commits.*proof-stamp/)

  const noArtifact = run(['round', 'close'])
  assert.equal(noArtifact.verdict, 'BLOCKED')
  assert.match(noArtifact.reasons[0], /09-pr-feedback\.md does not exist/)

  const artifact = path.join(runDir, 'artifacts', '09-pr-feedback.md')
  fs.mkdirSync(path.dirname(artifact), { recursive: true })
  const write = late => fs.writeFileSync(artifact, `---\nrun: T-7\nstage: PR-FEEDBACK\nstatus: draft\n---\n\n# PR Feedback\n\n# Pipeline details\n\n## Comments\nnone\n${late}`)
  write('')
  assert.match(run(['round', 'close']).reasons[0], /no '## Late commits' section/)

  write('\n## Late commits\n| Commit | Evidence command | Hits | Disposition |\n|---|---|---|---|\n| `0000000` | `git grep -n review_fix -- src` | 1 | safe because it is the only reader |\n')
  assert.match(run(['round', 'close']).reasons.join('\n'), new RegExp(`commit ${sha.slice(0, 11)} .*has no row`))

  write(`\n## Late commits\n| Commit | Evidence command | Hits | Disposition |\n|---|---|---|---|\n| \`${sha.slice(0, 9)}\` | \`git grep -n review_fix -- src\` | 4 | safe because it is the only reader |\n`)
  assert.match(run(['round', 'close']).reasons.join('\n'), /declares 4 hit\(s\).*re-running it now prints 1/, 'a late commit\'s row is re-run like any other evidence')

  write(`\n## Late commits\n| Commit | Evidence command | Hits | Disposition |\n|---|---|---|---|\n| \`${sha.slice(0, 9)}\` | \`git grep -n review_fix -- src\` | 1 | safe because it is the only reader |\n`)
  const closed = run(['round', 'close'])
  assert.equal(closed.verdict, 'OK', JSON.stringify(closed))

  const next = run(['round', 'open', 'pr'])
  assert.equal(next.late_commits, undefined, 'a commit an earlier round accounted for is not late again')
})

test('round: a late commit that moved the code under test needs the proofs re-stamped before the round closes', () => {
  const { home, repo, runDir } = closedRun()
  repo.git('checkout', '-qb', 'T-7-work')
  const state = readState(runDir)
  state.git.branch = 'T-7-work'
  state.git.base = execFileSync('git', ['-C', repo.dir, 'rev-parse', '--abbrev-ref', '@{-1}'], { encoding: 'utf8' }).trim()
  writeState(runDir, state)
  const run = args => cli([...args, '--run', 'T-7'], { home, cwd: repo.dir })
  const artifacts = path.join(runDir, 'artifacts')
  fs.mkdirSync(artifacts, { recursive: true })
  fs.writeFileSync(path.join(artifacts, '02-plan.md'), '---\nrun: T-7\nstage: PLAN\nstatus: complete\n---\n\n# Plan\n\n# Pipeline details\n\n## Affected files\n| Path | Change | New? |\n|---|---|---|\n| `src/util.sh` | changed | |\n')
  const stampNow = () => run(['proof-stamp']).proof_stamp
  const report = stamp => fs.writeFileSync(path.join(artifacts, '04-test-report.md'), `---\nrun: T-7\nstage: TEST\nstatus: complete\nproofs:\n  - { ac: 1, test: 'tests/app_test.sh:1', mutation: 'reverted the fix' }\nproof_stamp: ${stamp}\n---\n\n# Test report\n`)
  report(stampNow())

  fs.appendFileSync(path.join(runDir, 'events.jsonl'), JSON.stringify({ event: 'advanced', from: 'CI', to: 'SCRIBE', at: ago(4) }) + '\n')
  repo.write('src/util.sh', 'echo util-v2 review_fix\n'); repo.git('add', '-A')
  execFileSync('git', ['-C', repo.dir, 'commit', '-qm', 'address review'], { env: { ...process.env, GIT_COMMITTER_DATE: ago(2), GIT_AUTHOR_DATE: ago(2) } })
  const sha = execFileSync('git', ['-C', repo.dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

  assert.equal(run(['round', 'open', 'pr']).late_commits.length, 1)
  fs.writeFileSync(path.join(artifacts, '09-pr-feedback.md'), `---\nrun: T-7\nstage: PR-FEEDBACK\nstatus: draft\n---\n\n# PR Feedback\n\n# Pipeline details\n\n## Late commits\n| Commit | Evidence command | Hits | Disposition |\n|---|---|---|---|\n| \`${sha.slice(0, 11)}\` | \`git grep -n review_fix -- src\` | 1 | safe because nothing else reads it |\n`)
  const stale = run(['round', 'close'])
  assert.equal(stale.verdict, 'BLOCKED')
  assert.match(stale.reasons.join('\n'), /proof ledger .*04-test-report\.md is stamped .*Re-run every proof/)

  report(stampNow())
  assert.equal(run(['round', 'close']).verdict, 'OK')
})
