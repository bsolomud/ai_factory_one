import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { draftClaims } from '../src/claims.js'
import { validateProfile } from '../src/profile.js'
import { prAsks, splitAsks } from '../src/retro.js'
import { appendEvent, newState, writeState } from '../src/state.js'
import { validators } from '../src/validators.js'
import { cli, completeArtifact, installProfile, sandbox, standardRepo, STANDARD_PROFILE } from './helpers.js'

// What reviewers found on 25 PRs that no gate had asked about: a guard proven
// on the input in hand, a failure made quiet with nobody asking who hears it,
// a sentence in the PR description the code did not back, and asks written
// where the feedback procedure never looked.

const CONFIG = {
  stages: {
    PLAN: { output: 'artifacts/02-plan.md' },
    TEST: { output: 'artifacts/04-test-report.md' },
    REVIEW: { output: 'artifacts/05-review.md' },
    PR: { output: 'artifacts/06-pr-draft.md' }
  }
}

const GUARDS = { patterns: ['\\brescue\\b', '\\ballow_list\\b'], failure_patterns: ['\\brescue\\b'] }

function setup(profile = { guards: GUARDS }) {
  const { root } = sandbox()
  const repo = standardRepo(root, 'guards-repo')
  const runDir = path.join(root, 'run')
  const ctx = (stageName, output) => ({
    runDir, repoDir: repo.dir, stageName, stageDef: { output }, config: CONFIG,
    profile: { test_layout: { 'src/**': 'tests/' }, ...profile },
    state: newState({ runId: 'T-1', repo: 'r', stage: stageName })
  })
  return { repo, runDir, ctx }
}

test('profile: guards.patterns and guards.failure_patterns are lists of valid regexes', () => {
  const errors = p => validateProfile({ repo: 'r', commands: {}, ...p }).errors.filter(e => /guards/.test(e))
  assert.deepEqual(errors({ guards: GUARDS }), [])
  assert.match(errors({ guards: { patterns: 'rescue' } })[0], /guards\.patterns must be a list/)
  assert.match(errors({ guards: { failure_patterns: ['('] } })[0], /not a valid regex/)
  assert.match(errors({ guards: [] })[0], /must be a mapping/)
})

test('guard_classes: every guard the change adds lists its class and members at TEST, and proves each at REVIEW', () => {
  const { repo, runDir, ctx } = setup()
  const test_ = ctx('TEST', 'artifacts/04-test-report.md')
  const review = ctx('REVIEW', 'artifacts/05-review.md')
  const report = classes => completeArtifact(runDir, 'artifacts/04-test-report.md', 'T-1', 'TEST', classes === undefined ? {} : { 'Input classes': classes })
  report()
  assert.equal(validators.guard_classes(test_, 'listed').ok, true, 'no guard added: nothing to list')

  repo.write('src/app.sh', 'echo app-v1\nfetch || rescue TimeoutError\n')
  repo.write('tests/app_test.sh', '#!/usr/bin/env bash\n# rescue in a test is the test\'s own business\nexit 0\n')
  let r = validators.guard_classes(test_, 'listed')
  assert.equal(r.ok, false)
  assert.match(r.reasons[0], /adds 1 guard\(s\).*## Input classes.*src\/app\.sh:2 "fetch \|\| rescue TimeoutError"/)
  assert.equal(validators.guard_classes({ ...test_, profile: {} }, 'listed').ok, true, 'a repo that declared no guard patterns is not judged')

  const head = '| Guard | Class | Member | Proof |\n|---|---|---|---|\n'
  report(head + '| `src/util.sh:1` | network errors | timeout | `tests/app_test.sh` |')
  assert.match(validators.guard_classes(test_, 'listed').reasons[0], /1 guard\(s\) have no row/)

  report(head + '| `src/app.sh:2` | every error the client raises | timeout | |\n| `src/app.sh:2` | every error the client raises | certificate failure | |')
  assert.equal(validators.guard_classes(test_, 'listed').ok, true, 'TEST asks for the list, not yet the proof')
  r = validators.guard_classes(review, 'proven')
  assert.equal(r.ok, false)
  assert.equal(r.reasons.length, 2)
  assert.match(r.reasons[1], /member "certificate failure" has neither a test/)

  const proven = proof => report(head + `| \`src/app.sh:2\` | every error the client raises | timeout | \`tests/app_test.sh\` |\n| \`src/app.sh:2\` | every error the client raises | certificate failure | ${proof} |`)
  proven('not reachable: `git grep -n CertificateError -- src` = 3')
  assert.match(validators.guard_classes(review, 'proven').reasons[0], /declares 3 line\(s\).*re-running it prints 0/)
  proven('not reachable because nothing verifies certificates')
  assert.match(validators.guard_classes(review, 'proven').reasons[0], /needs the search that shows it/)
  proven('not reachable: `git grep -n CertificateError -- src` = 0')
  assert.equal(validators.guard_classes(review, 'proven').ok, true)
})

test('failure_paths: a plan step that makes a failure quiet needs its failure-path row', () => {
  const { runDir, ctx } = setup()
  const plan = ctx('PLAN', 'artifacts/02-plan.md')
  const write = (how, coupling) => completeArtifact(runDir, 'artifacts/02-plan.md', 'T-1', 'PLAN', { "How we'll build it": how, Coupling: coupling })
  const head = '| Subject | Evidence command | Hits | Disposition |\n|---|---|---|---|\n'
  const plain = '| `app` readers | `git grep -n app-v1 -- src` | 1 | safe because it is the only reader |'

  write('1. Rename the greeting.', head + plain)
  assert.equal(validators.failure_paths(plan, 'Coupling').ok, true, 'no failure is made quiet')

  write('1. Retry the sync when the remote is down.', head + plain)
  let r = validators.failure_paths(plan, 'Coupling')
  assert.equal(r.ok, false)
  assert.match(r.reasons[0], /no failure-path row.*Reported by.*Caller sees.*Bounded by/s)

  const row = disposition => write('1. Retry the sync when the remote is down.', head + plain + `\n| failure-path: the sync when the remote is down | \`git grep -n app-v1 -- src\` | 1 | ${disposition} |`)
  row('Reported by: the error tracker on every failure; Caller sees: an empty list')
  assert.match(validators.failure_paths(plan, 'Coupling').reasons[0], /does not answer 'Bounded by'/)

  row('Reported by: the error tracker on every failure; Caller sees: an empty list, shown as "nothing yet"; Bounded by: the client timeout')
  assert.match(validators.failure_paths(plan, 'Coupling').reasons[0], /names a limit but not where it is set/)

  row('Reported by: the error tracker on every failure; Caller sees: an empty list; Bounded by: the client timeout `git grep -n no_such_timeout -- src`')
  assert.match(validators.failure_paths(plan, 'Coupling').reasons[0], /prints nothing.*none set/)

  row('Reported by: the error tracker on every failure; Caller sees: an empty list; Bounded by: the client timeout `git grep -n util-v1 -- src`')
  assert.equal(validators.failure_paths(plan, 'Coupling').ok, true)

  row('Reported by: the error tracker, only on exhaustion; Caller sees: an empty list; Bounded by: none set')
  assert.match(validators.failure_paths(plan, 'Coupling').reasons[0], /that is a decision.*Decision:/)
  row('Reported by: the error tracker, only on exhaustion; Caller sees: an empty list; Bounded by: none set; Decision: report the first failure too and cap retries at three days')
  assert.equal(validators.failure_paths(plan, 'Coupling').ok, true)
})

test('failure_paths: failure handling the diff adds needs a row naming its file at REVIEW', () => {
  const { repo, runDir, ctx } = setup()
  const review = ctx('REVIEW', 'artifacts/05-review.md')
  const head = '| Subject | Evidence command | Hits | Disposition |\n|---|---|---|---|\n'
  const write = rows => completeArtifact(runDir, 'artifacts/05-review.md', 'T-1', 'REVIEW', { Coupling: head + rows })
  write('| `app` readers | `git grep -n app-v1 -- src` | 0 | safe |')
  assert.equal(validators.failure_paths(review, 'Coupling').ok, true)

  repo.write('src/app.sh', 'echo app-v1\nfetch || rescue TimeoutError\n')
  assert.match(validators.failure_paths(review, 'Coupling').reasons[0], /adds failure handling in src\/app\.sh \(line 2\)/)
  write('| failure-path: `src/app.sh` fetch | `git grep -n fetch -- src` | 1 | Reported by: the log, on every failure; Caller sees: nothing printed; Bounded by: none set; Decision: leave unbounded, the developer chose it for this script |')
  assert.equal(validators.failure_paths(review, 'Coupling').ok, true)
})

test('draftClaims + pr_claims: the PR description\'s own claims are proven, narrowed or carried', () => {
  assert.deepEqual(draftClaims('## Description\nAdds a field to the form.\n```\nall of this is code\n```\n- Timing is unchanged.\n\n## Ops notes\nNone.\n\n# Pipeline details\n## Claims written\n| every |', ['Description', 'Ops notes']).map(c => c.text), ['Timing is unchanged.'])

  const { runDir, ctx } = setup()
  const pr = ctx('PR', 'artifacts/06-pr-draft.md')
  const draft = (testing, claims) => {
    const file = path.join(runDir, 'artifacts/06-pr-draft.md')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `---\nrun: T-1\nstage: PR\nstatus: complete\n---\n\n# PR Draft\n\n## Title\nT-1 rename\n\n## Description\nTiming is unchanged.\nThe sibling form is being fixed elsewhere.\nAdds a greeting.\n\n## Testing notes\n${testing}\n\n## Ops notes\nNone.\n\n## Reviewer guidance\nRead the form first.\n${claims === undefined ? '' : `\n# Pipeline details\n\n## Claims written\n${claims}\n`}`)
  }
  draft('Run the suite.')
  let r = validators.pr_claims(pr)
  assert.equal(r.ok, false)
  assert.match(r.reasons[0], /makes 2 claim\(s\).*# Pipeline details.*Timing is unchanged/s)

  const head = '| Claim | Proof | PR note |\n|---|---|---|\n'
  draft('Run the suite.', head + '| Timing is unchanged | read the code | |')
  r = validators.pr_claims(pr)
  assert.match(r.reasons[0], /1 claim\(s\) in the PR draft have no row.*being fixed elsewhere/)
  assert.match(r.reasons[1], /Proof must show what was run/)

  draft('Run the suite.', head + '| Timing is unchanged | `tests/app_test.sh` ran in 2s before and after | |\n| The sibling form is being fixed elsewhere | `gh pr view 12` | |')
  assert.match(validators.pr_claims(pr).reasons[0], /outside this repo.*the link AND the command/)

  draft('Run the suite.', head + '| Timing is unchanged | Not verified | Nobody timed the two-step path. |\n| The sibling form is being fixed elsewhere | https://example.com/acme/app/pull/12 read with `gh pr view 12` | |')
  assert.match(validators.pr_claims(pr).reasons[0], /Testing notes.*word for word.*Nobody timed the two-step path/)

  draft('Run the suite. Nobody timed the two-step path.', head + '| Timing is unchanged | Not verified | Nobody timed the two-step path. |\n| The sibling form is being fixed elsewhere | https://example.com/acme/app/pull/12 read with `gh pr view 12` | |')
  assert.deepEqual(validators.pr_claims(pr), { ok: true })
})

test('splitAsks + prAsks: every ask since the last round, wherever the reviewer wrote it', () => {
  assert.deepEqual(splitAsks('Approving.\n\n- fix the sibling form too\n- the description is stale\n\n### Previously missed\nthe cache write fails silently above the limit'),
    ['fix the sibling form too', 'the description is stale', 'Previously missed the cache write fails silently above the limit'])
  assert.deepEqual(splitAsks('please merge the base so CI runs on the current toolchain'), ['please merge the base so CI runs on the current toolchain'])
  assert.deepEqual(splitAsks(''), [])

  const user = login => ({ login, __typename: 'User' })
  const pr = {
    author: { login: 'dev1' },
    reviewThreads: { nodes: [
      { path: 'src/app.sh', line: 3, comments: { nodes: [{ author: user('reviewer1'), body: 'an empty value still crashes this', createdAt: '2026-10-19T10:00:00Z' }] } },
      { path: 'src/app.sh', line: 9, comments: { nodes: [{ author: user('dev1'), body: 'note to self', createdAt: '2026-10-19T09:00:00Z' }] } }] },
    reviews: { nodes: [
      { author: user('reviewer1'), state: 'APPROVED', body: '- fix the sibling form too\n- open a follow-up for the report', submittedAt: '2026-10-20T09:00:00Z' },
      { author: user('reviewer1'), state: 'APPROVED', body: '', submittedAt: '2026-10-20T09:30:00Z' }] },
    comments: { nodes: [{ author: user('reviewer2'), body: 'merge the base so CI runs on the current toolchain', createdAt: '2026-10-21T08:00:00Z' }] }
  }
  const asks = prAsks(pr)
  assert.deepEqual(asks.map(a => [a.id, a.kind, a.where]), [['A1', 'thread', 'src/app.sh:3'], ['A2', 'review', 'approved'], ['A3', 'review', 'approved'], ['A4', 'comment', 'conversation']])
  assert.deepEqual(prAsks(pr, Date.parse('2026-10-20T12:00:00Z')).map(a => a.text), ['merge the base so CI runs on the current toolchain'])
})

test('round: a PR round takes in every ask and closes only when each has an answer', () => {
  const { root, home } = sandbox()
  const repo = standardRepo(root, 'asks-repo')
  const slug = 'example.com-test-asks-repo'
  installProfile(home, slug, STANDARD_PROFILE)
  const branch = execFileSync('git', ['-C', repo.dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim()
  const runDir = path.join(home, 'repos', slug, 'runs', 'T-7')
  const state = newState({ runId: 'T-7', repo: slug, stage: 'DONE', branch })
  writeState(runDir, state)
  appendEvent(runDir, { event: 'pr_opened', number: 77, url: 'https://example.com/acme/app/pull/77', head: 'x' })
  const user = login => ({ login, __typename: 'User' })
  fs.writeFileSync(path.join(root, 'gql.json'), JSON.stringify({ data: { repository: { pullRequest: {
    state: 'OPEN', author: { login: 'dev1' },
    reviewThreads: { nodes: [{ path: 'src/app.sh', line: 1, comments: { nodes: [{ author: user('reviewer1'), body: 'an empty value | still crashes this', createdAt: '2026-10-19T10:00:00Z' }] } }] },
    reviews: { nodes: [{ author: user('reviewer1'), state: 'APPROVED', body: '- fix the sibling form too\n- open a follow-up for the report', submittedAt: '2026-10-20T09:00:00Z' }] },
    comments: { nodes: [] } } } } }))
  const bin = path.join(root, 'gh-shim')
  fs.writeFileSync(bin, `#!/bin/sh\ncase "$1 $2" in\n  "repo view") echo '{"nameWithOwner":"acme/app"}';;\n  "api graphql") cat '${root}/gql.json';;\n  *) exit 2;;\nesac\n`, { mode: 0o755 })
  const run = args => cli([...args, '--run', 'T-7'], { home, cwd: repo.dir, env: { PIPELINE_GH: bin } })

  const opened = run(['round', 'open', 'pr'])
  assert.equal(opened.verdict, 'OK')
  assert.deepEqual(opened.asks.map(a => a.id), ['A1', 'A2', 'A3'], 'the approval\'s two bullets are asks too')
  assert.match(opened.comment_rows[0], /^\| A1 \| @reviewer1 · src\/app\.sh:1 \| "an empty value \\\| still crashes this"/)

  assert.match(run(['round', 'close']).reasons[0], /09-pr-feedback\.md does not exist yet.*3 ask\(s\)/)
  const sha = execFileSync('git', ['-C', repo.dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const outcome = rows => {
    const file = path.join(runDir, 'artifacts', '09-pr-feedback.md')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `---\nrun: T-7\nstage: PR-FEEDBACK\nstatus: draft\n---\n\n# PR Feedback\n\n# Pipeline details\n\n## Outcome\n| Ask | Outcome | Reference |\n|---|---|---|\n${rows}\n`)
  }
  outcome('| A1 | fixed | 0000000aaaa |\n| A2 | deferred | will do later |')
  const r = run(['round', 'close'])
  assert.equal(r.verdict, 'BLOCKED')
  assert.match(r.reasons[0], /1 ask\(s\) this round took in have no row.*A3/)
  assert.match(r.reasons[1], /A1 is 'fixed' but its Reference names no commit that exists/)
  assert.match(r.reasons[2], /A2 is 'deferred' with nothing behind it/)

  outcome(`| A1 | fixed | ${sha.slice(0, 10)} |\n| A2 | deferred | no ticket — the developer picked it |\n| A3 | accepted | reopen IMPLEMENT |`)
  assert.equal(run(['round', 'close']).verdict, 'OK')

  const next = run(['round', 'open', 'pr'])
  assert.equal(next.asks, undefined, 'asks an earlier round took in are not asked again')
})

test('round: an unreachable code host opens the round and says the asks were not fetched', () => {
  const { root, home } = sandbox()
  const repo = standardRepo(root, 'blind-repo')
  const slug = 'example.com-test-blind-repo'
  installProfile(home, slug, STANDARD_PROFILE)
  const runDir = path.join(home, 'repos', slug, 'runs', 'T-7')
  writeState(runDir, newState({ runId: 'T-7', repo: slug, stage: 'DONE' }))
  appendEvent(runDir, { event: 'pr_opened', number: 77, url: 'u', head: 'x' })
  const opened = cli(['round', 'open', 'pr', '--run', 'T-7'], { home, cwd: repo.dir })
  assert.equal(opened.verdict, 'OK')
  assert.match(opened.asks_note, /could not be asked.*review bodies AND conversation comments/)
  assert.equal(cli(['round', 'close', '--run', 'T-7'], { home, cwd: repo.dir }).verdict, 'OK')
})

test('review_asks_current: asks newer than the last round are reported at CI; silence when the host cannot be asked', () => {
  const { runDir, ctx } = setup()
  const root = path.dirname(runDir)
  const ci = ctx('CI', 'artifacts/07-ci-analysis.md')
  fs.mkdirSync(runDir, { recursive: true })
  assert.equal(validators.review_asks_current(ci).ok, true, 'no PR recorded')
  appendEvent(runDir, { event: 'pr_opened', number: 77, url: 'u', head: 'x' })
  const before = process.env.PIPELINE_GH
  try {
    process.env.PIPELINE_GH = path.join(root, 'no-gh')
    assert.equal(validators.review_asks_current(ci).ok, true, 'fail open')
    fs.writeFileSync(path.join(root, 'gql.json'), JSON.stringify({ data: { repository: { pullRequest: {
      state: 'OPEN', author: { login: 'dev1' }, reviewThreads: { nodes: [] }, reviews: { nodes: [] },
      comments: { nodes: [{ author: { login: 'reviewer2', __typename: 'User' }, body: 'merge the base first', createdAt: new Date().toISOString() }] } } } } }))
    const bin = path.join(root, 'gh-shim')
    fs.writeFileSync(bin, `#!/bin/sh\ncase "$1 $2" in\n  "repo view") echo '{"nameWithOwner":"acme/app"}';;\n  "api graphql") cat '${root}/gql.json';;\n  *) exit 2;;\nesac\n`, { mode: 0o755 })
    process.env.PIPELINE_GH = bin
    const r = validators.review_asks_current(ci)
    assert.equal(r.ok, false)
    assert.match(r.reasons[0], /PR #77 has 1 ask\(s\) newer than the last feedback round.*merge the base first.*pipeline round open pr/)
    fs.appendFileSync(path.join(runDir, 'events.jsonl'), JSON.stringify({ event: 'round_opened', n: 1, source: 'pr', at: new Date(Date.now() + 5000).toISOString() }) + '\n')
    assert.equal(validators.review_asks_current(ci).ok, true, 'a round opened since took them in')
  } finally {
    if (before === undefined) delete process.env.PIPELINE_GH; else process.env.PIPELINE_GH = before
  }
})
