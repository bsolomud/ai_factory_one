import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'

// The command slots whose absence is a genuine verification gap. Any OTHER slot
// (e.g. post_change_hooks) is optional infrastructure — its absence is
// "not configured", not an UNVERIFIED coverage hole.
export const REQUIRED_SLOTS = ['lint_changed', 'test_targeted']

// The files a review takes its rules from. A change that edits them must not
// be judged by its own edit — the reviewer reads them as they are on the base
// (`pipeline base-rules`). Every skill or doc the profile binds from the repo,
// the agent instruction files at the root, and whatever the profile adds under
// `review_rules:`.
export const RULE_FILES = ['AGENTS.md', 'CLAUDE.md', 'REVIEW.md', '.claude/rules/**']

export function reviewRuleGlobs(profile) {
  const bound = Object.values(profile?.bindings || {})
    .filter(b => b?.source === 'repo' && typeof b.path === 'string' && b.path)
    .flatMap(b => {
      const p = b.path.replace(/^\.\//, '').replace(/\/$/, '')
      return [p, `${p}/**`]
    })
  const extra = Array.isArray(profile?.review_rules) ? profile.review_rules.filter(g => typeof g === 'string') : []
  return [...new Set([...RULE_FILES, ...bound, ...extra])]
}

export function loadProfile(file) {
  if (!fs.existsSync(file)) return null
  return YAML.parse(fs.readFileSync(file, 'utf8'))
}

// Plain-language schema check (the `doctor` command). Returns {errors, warnings}
// so a hand-written profile fails fast and legibly instead of deep inside a stage.
export function validateProfile(profile) {
  const errors = []
  const warnings = []
  if (!profile || typeof profile !== 'object') return { errors: ['profile is empty or not a YAML mapping'], warnings }

  if (!('commands' in profile)) errors.push("missing 'commands:' — add it (an empty mapping is fine; slots left empty become UNVERIFIED checks)")
  else if (profile.commands && typeof profile.commands === 'object') {
    for (const slot of REQUIRED_SLOTS) {
      if (!(slot in profile.commands)) warnings.push(`no '${slot}' command — that check will be recorded UNVERIFIED (a real coverage gap) at every gate`)
    }
    for (const [slot, val] of Object.entries(profile.commands)) {
      const entries = Array.isArray(val) ? val : [val]
      for (const e of entries) {
        const cmd = typeof e === 'string' ? e : e?.run
        if (e && !cmd) errors.push(`commands.${slot}: list item has no 'run:' string`)
        if (typeof e === 'object' && e && 'when' in e && typeof e.when !== 'string') errors.push(`commands.${slot}: 'when' must be a glob string`)
      }
    }
  }

  if ('no_touch' in profile && !Array.isArray(profile.no_touch)) errors.push("'no_touch' must be a list of globs")
  if ('generated' in profile) {
    const shape = "'generated' must be a list of { path, from } — path: a glob of files a command writes; from: the glob (or list of globs) of the inputs they are rebuilt from"
    if (!Array.isArray(profile.generated)) errors.push(shape)
    else if (profile.generated.some(g => !g || typeof g.path !== 'string' || !g.path || !fromGlobs(g).length)) errors.push(shape)
  }
  if ('test_layout' in profile && (typeof profile.test_layout !== 'object' || Array.isArray(profile.test_layout))) errors.push("'test_layout' must be a mapping of src-glob → test-dir")
  if ('keyed_files' in profile) {
    if (!Array.isArray(profile.keyed_files)) errors.push("'keyed_files' must be a list of { glob, key } — key is a regex on the file name whose first group is the key")
    else for (const k of profile.keyed_files) {
      if (!k || typeof k.glob !== 'string' || typeof k.key !== 'string') { errors.push("keyed_files: each entry needs 'glob' and 'key' strings"); continue }
      try { if (!/\((?!\?:)/.test(k.key)) errors.push(`keyed_files: key '${k.key}' needs a capture group around the key`); new RegExp(k.key) } catch (e) { errors.push(`keyed_files: key '${k.key}' is not a valid regex: ${e.message}`) }
    }
  }
  if ('guards' in profile) {
    const g = profile.guards
    if (!g || typeof g !== 'object' || Array.isArray(g)) errors.push("'guards' must be a mapping: { patterns: [regex…], failure_patterns: [regex…] }")
    else for (const key of ['patterns', 'failure_patterns']) {
      if (!(key in g)) continue
      if (!Array.isArray(g[key]) || g[key].some(p => typeof p !== 'string' || !p)) { errors.push(`guards.${key} must be a list of regex strings — each matches an added line that is a guard`); continue }
      for (const p of g[key]) try { new RegExp(p) } catch (e) { errors.push(`guards.${key}: '${p}' is not a valid regex: ${e.message}`) }
    }
  }
  if ('test_file_pattern' in profile) {
    if (typeof profile.test_file_pattern !== 'string') errors.push("'test_file_pattern' must be a string (a JS regex)")
    else try { new RegExp(profile.test_file_pattern) } catch (e) { errors.push(`'test_file_pattern' is not a valid regex: ${e.message}`) }
  }
  if ('review_rules' in profile && (!Array.isArray(profile.review_rules) || profile.review_rules.some(g => typeof g !== 'string'))) errors.push("'review_rules' must be a list of globs — extra files a review takes its rules from")
  const base = profile.conventions?.base_branch
  if (!base) warnings.push("no conventions.base_branch — defaulting to 'master'; set it if the repo uses 'main'")

  for (const [cap, b] of Object.entries(profile.bindings || {})) {
    if (!b || typeof b !== 'object') { errors.push(`bindings.${cap} must be a mapping`); continue }
    if (!['repo', 'builtin'].includes(b.source)) errors.push(`bindings.${cap}.source must be 'repo' or 'builtin' (got '${b.source}')`)
    if (b.source === 'repo' && !b.path) errors.push(`bindings.${cap}: source 'repo' needs a 'path'`)
    if (b.source === 'repo' && !b.sha) warnings.push(`bindings.${cap}: no content hash — staleness of this binding cannot be detected`)
  }
  return { errors, warnings }
}

// Guard-shaped lines, as the repo's profile describes them: `guards.patterns`
// (rescue and catch clauses, allow / deny / filter / permit lists, fallback
// flags, lookups that raise on a missing record, scoping calls) and
// `guards.failure_patterns` (the subset that turns a failure into a skip, a
// retry or an empty result). Regexes on a line of code — the tool knows no
// language, so with none declared there is nothing to match.
export function guardPatterns(profile, key = 'patterns') {
  const list = Array.isArray(profile?.guards?.[key]) ? profile.guards[key] : []
  return list.flatMap(p => { try { return [new RegExp(p)] } catch { return [] } })
}

// Files a command writes, never a person: a schema dump, generated API docs,
// a lockfile. `no_touch` could only say "never", so the change such a file is
// rebuilt FOR was blocked every time (five recorded blocks), and the one way
// through needed a commit. A rule names the output and the inputs it is
// rebuilt from; the output may change in a change that also changes an input.
// Hand edits stay refused where they happen — the write hook still reads
// no_touch. Malformed entries are dropped here and named by `doctor`.
const fromGlobs = rule => (Array.isArray(rule?.from) ? rule.from : [rule?.from]).filter(g => typeof g === 'string' && g)

export function generatedRules(profile) {
  return (Array.isArray(profile?.generated) ? profile.generated : [])
    .filter(g => g && typeof g.path === 'string' && g.path && fromGlobs(g).length)
    .map(g => ({ path: g.path, from: fromGlobs(g) }))
}

// A slot value may be: a string, a list of strings, or a list of
// { when: <glob>, run: <cmd> } hooks. Normalized to [{ run, when? }].
export function resolveSlot(profile, slot) {
  const raw = profile?.commands?.[slot]
  if (raw == null || raw === '') return []
  const list = Array.isArray(raw) ? raw : [raw]
  return list
    .map(entry => (typeof entry === 'string' ? { run: entry } : entry))
    .filter(e => e && e.run)
}

// A profile command reduced to the prefix a host permission rule can match:
// leading VAR=VAL assignments dropped, then tokens taken until the first flag
// or {placeholder}. `TZ=UTC yarn jest {targeted_specs}` → `yarn jest`.
export function commandPrefix(cmd) {
  const tokens = String(cmd).trim().split(/\s+/)
  const out = []
  let i = 0
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++
  for (; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.startsWith('-') || t.includes('{') || t.includes('&&') || t.includes('|')) break
    out.push(t)
  }
  return out.join(' ')
}

// Files changed vs the base branch — what "this change" means. By default TRACKED
// changes only (`git diff --name-only <base>` covers committed + uncommitted edits
// to tracked files). Ambient untracked files (stray .md/.json, editor scratch) are
// NOT the change and must never be fed to a linter — a pilot run hit exactly this:
// untracked files were globbed into rubocop, which errored parsing them as Ruby
// and blocked the gate. The write-boundary check opts INTO untracked
// (`includeUntracked: true`) because a run's brand-new, not-yet-committed file is
// legitimately a boundary concern.
// The repo's currently-untracked files (respecting .gitignore / .git/info/exclude
// via --exclude-standard). Snapshotted at run start into state.git.baseline_untracked
// so the write-boundary check can leave the developer's ambient scratch alone: the
// pipeline only owns the untracked files IT creates during the run, never files that
// were already sitting untracked in the working tree before the run began.
export function untrackedFiles(repoDir) {
  try {
    return execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: repoDir, encoding: 'utf8' })
      .split('\n').map(f => f.trim()).filter(Boolean)
  } catch {
    return []
  }
}

// The branch currently checked out — null when detached or not a repo. Runs
// record their working branch so the guard can resolve WHICH run the developer
// is in when several are active, instead of keying enforcement off an
// arbitrary one.
// Reads .git/HEAD directly (~0.1ms) because the guard calls this on the
// PreToolUse hot path — a git subprocess (~10-30ms) per guarded tool call
// would dominate its budget. Falls back to git for layouts the fast path
// doesn't cover (worktrees, submodules: .git is a file, not a directory).
export function currentBranch(repoDir) {
  try {
    const head = fs.readFileSync(path.join(repoDir, '.git', 'HEAD'), 'utf8').trim()
    const m = head.match(/^ref: refs\/heads\/(.+)$/)
    if (m) return m[1]
    if (/^[0-9a-f]{40,64}$/i.test(head)) return null // detached HEAD
  } catch { /* .git is a file (worktree) or unreadable — ask git */ }
  try {
    const out = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()
    return out && out !== 'HEAD' ? out : null
  } catch {
    return null
  }
}

// Which commit "this change" is diffed from. The profile convention (usually
// the trunk) is right for a run that starts on the trunk and catastrophic for a
// run STACKED on an open feature branch: the diff then spans that whole branch,
// so the boundary check emits a reason per foreign file, lint runs over hundreds
// of them, and targeted tests balloon into a suite run. That defect was recorded
// as a knowledge fact and RECURRED — `framework-proposals.md` calls it a second
// strike — which is what moved the fix into code.
//
// Rule: if HEAD sits on a branch that is not the profile base and carries
// commits the base does not, the run stacks on it. Detection only; the caller
// decides (it also knows which branches other runs have claimed) and `set-base`
// overrides at any time.
export function detectBase(repoDir, profileBase) {
  const keep = { base: profileBase, autodetected: false, reason: null, branch: null, ahead: 0 }
  const branch = currentBranch(repoDir)
  if (!branch || branch === profileBase) return keep
  const resolves = ref => {
    try {
      execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: repoDir, stdio: 'pipe' })
      return true
    } catch { return false }
  }
  if (!resolves(profileBase)) {
    return { base: branch, autodetected: true, branch, ahead: 0, reason: `the profile's base branch '${profileBase}' does not resolve in this checkout — using the checked-out branch '${branch}' as the run base` }
  }
  let ahead = 0
  try {
    ahead = parseInt(execFileSync('git', ['rev-list', '--count', `${profileBase}..HEAD`], { cwd: repoDir, encoding: 'utf8' }).trim(), 10)
  } catch { return keep }
  if (!Number.isInteger(ahead) || ahead === 0) return keep
  return {
    base: branch,
    autodetected: true,
    branch,
    ahead,
    reason: `HEAD is on '${branch}', ${ahead} commit(s) ahead of '${profileBase}' — this run stacks on it, so "this change" is diffed from '${branch}' and not from the trunk`
  }
}

// What "this change" is diffed from: the newest common ancestor of HEAD with
// the base as the remote has it and as the local branch has it. Diffing the
// working tree against a base TIP counts every commit the base gained since
// the branch left it as the run's own change, reversed: a stale or moved local
// trunk produced 215 phantom files in one pilot run, blocked advances, and
// narrowed a review in another (three strikes). Falls back to `base` itself
// when git cannot answer.
export function diffBase(repoDir, base) {
  const b = String(base || 'master').replace(/^origin\//, '')
  const git = args => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const bases = []
  for (const ref of [`origin/${b}`, b]) {
    try { git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) } catch { continue }
    try { bases.push(git(['merge-base', ref, 'HEAD'])) } catch { bases.push(git(['rev-parse', ref])) }
  }
  if (!bases.length) return base
  // The newest: one that every other candidate is an ancestor of.
  return bases.find(c => bases.every(o => o === c || isAncestor(repoDir, o, c))) || bases[0]
}

function isAncestor(repoDir, a, b) {
  try { execFileSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: repoDir, stdio: 'ignore' }); return true } catch { return false }
}

// A digest of "this change" as it stands: the diff from the common ancestor
// plus every untracked file the run created. Equal digests mean the code a
// stage certified is the code that is there now.
export function treeDigest(repoDir, base, ambient = new Set()) {
  try {
    const h = createHash('sha256')
    h.update(execFileSync('git', ['diff', '--binary', '--no-ext-diff', diffBase(repoDir, base)], { cwd: repoDir, maxBuffer: 1 << 28 }))
    for (const f of untrackedFiles(repoDir).filter(f => !ambient.has(f)).sort()) {
      h.update(f)
      try { h.update(fs.readFileSync(path.join(repoDir, f))) } catch { /* vanished */ }
    }
    return 'sha256:' + h.digest('hex')
  } catch { return null }
}

// includeDeleted is for the write boundary alone. A linter must never be handed
// a path that is gone (see below), but the boundary asks a different question —
// "what did this change touch?" — and a removed file is touched: a run that
// deleted a no_touch file, or one the plan never named, passed the gate unseen.
// --no-renames with it, so a move reports the path it left as well as the one
// it landed on.
export function changedFiles(repoDir, base, { includeUntracked = false, includeDeleted = false } = {}) {
  const out = new Set()
  const run = args => {
    try {
      return execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' })
    } catch {
      return ''
    }
  }
  // --diff-filter=d drops DELETED paths. A path the change removed is still
  // "changed", but it no longer exists in the worktree, so handing it to a linter
  // is an error, not a finding: `rubocop <deleted>.rb` exits 2 with "No such file
  // or directory" and false-BLOCKS the gate for every later stage. Same failure
  // class as the untracked-files note above — the linter must only ever see files
  // that are on disk right now.
  const filter = includeDeleted ? ['--no-renames'] : ['--diff-filter=d']
  for (const f of run(['diff', '--name-only', ...filter, diffBase(repoDir, base)]).split('\n')) if (f.trim()) out.add(f.trim())
  if (includeUntracked) {
    for (const f of run(['ls-files', '--others', '--exclude-standard']).split('\n')) if (f.trim()) out.add(f.trim())
  }
  return [...out]
}

// What counts as a runnable test file. Extension-agnostic (foo_spec.rb,
// foo_test.sh, bar.test.js, bar.spec.tsx) but deliberately excludes the
// non-runnable inhabitants of test dirs — factories, rails_helper.rb,
// spec/support/**, Jest setup files. Feeding those to the runner errors the
// whole invocation (a pilot run: a changed factory file passed to the test runner →
// a duplicate-definition error → gate false-BLOCKED). Repos with
// other conventions (e.g. Python's test_*.py) set profile.test_file_pattern.
const DEFAULT_TEST_FILE_RE = /(_test|_spec|\.test|\.spec)\.[^./]+$/

export function isTestFile(file, profile) {
  return (profile?.test_file_pattern ? new RegExp(profile.test_file_pattern) : DEFAULT_TEST_FILE_RE).test(file)
}

// Targeted tests for the changed files, via the profile's test_layout mapping
// (src-prefix glob → test dir). Conservative: only returns test files that
// actually exist — resolving nothing yields [] and the caller records UNVERIFIED
// rather than accidentally running an entire suite.
export function targetedTests(repoDir, files, profile) {
  const layout = profile?.test_layout || {}
  const found = new Set()
  const testRe = profile?.test_file_pattern
    ? new RegExp(profile.test_file_pattern)
    : DEFAULT_TEST_FILE_RE
  // dir + '/' so a test dir 'spec' can't prefix-match a sibling like
  // 'spec_helper.rb' or 'specs_old/'.
  const testDirs = Object.values(layout).map(d => (d.endsWith('/') ? d : d + '/'))
  for (const file of files) {
    if (testDirs.some(dir => file.startsWith(dir))) { // changed file IS under a test dir
      if (testRe.test(file)) found.add(file)          // ...but only runnable tests run
      continue                                        // helpers/factories contribute nothing
    }
    for (const [srcGlob, testDir] of Object.entries(layout)) {
      const prefix = srcGlob.split('*')[0]
      if (!file.startsWith(prefix)) continue
      const rest = file.slice(prefix.length)
      const stem = path.join(testDir, rest.replace(/\.[^./]+$/, ''))
      const dir = path.join(repoDir, path.dirname(stem))
      if (!fs.existsSync(dir)) continue
      const base = path.basename(stem)
      for (const candidate of fs.readdirSync(dir)) {
        if ((candidate.startsWith(base + '_') || candidate.startsWith(base + '.')) && testRe.test(candidate)) {
          found.add(path.join(path.dirname(stem), candidate))
        }
      }
    }
  }
  return [...found]
}

// Changed SOURCE files that map to a test_layout entry but have no existing
// mirror spec — a genuine coverage gap, distinct from config/view/spec-only
// changes that legitimately run no test. Used to make the UNVERIFIED signal
// honest without ever auto-running a forbidden full suite.
export function sourceFilesNeedingSpecs(repoDir, files, profile) {
  const layout = profile?.test_layout || {}
  const testDirs = Object.values(layout)
  const srcPrefixes = Object.keys(layout).map(g => g.split('*')[0])
  return files.filter(file => {
    if (testDirs.some(dir => file.startsWith(dir))) return false // the file IS a test
    const isSource = srcPrefixes.some(p => file.startsWith(p))
    if (!isSource) return false                                  // config/view/etc — not expected to have a spec
    return targetedTests(repoDir, [file], profile).length === 0  // maps to a src-glob but no spec exists
  })
}

const shellQuote = f => `'${f.replace(/'/g, `'\\''`)}'`

// {placeholder} substitution. Returns null (→ skip the command) when a
// placeholder resolves to nothing — never run a command with a hole in it.
// {env_number}: the run's own environment number (a worktree run's private
// test database and the like), '' outside a worktree run — the repo's default
// environment. It is a value, not a file list, so it never skips a command.
export function substitute(cmd, { files = [], tests = [], envNumber = null } = {}) {
  cmd = cmd.replace(/\{env_number\}/g, envNumber == null ? '' : String(envNumber))
  const values = {
    changed_files:  files,
    changed_haml:   files.filter(f => f.endsWith('.haml')),
    changed_js:     files.filter(f => /\.(js|jsx|ts|tsx)$/.test(f)),
    targeted_specs: tests,
    targeted_tests: tests
  }
  let empty = null
  const out = cmd.replace(/\{(\w+)\}/g, (m, key) => {
    const val = values[key]
    if (val === undefined) { empty = `unknown placeholder {${key}}`; return m }
    if (val.length === 0) { empty = `{${key}} resolved to no files`; return m }
    return val.map(shellQuote).join(' ')
  })
  return empty ? { skip: empty } : { cmd: out }
}

// Minimal glob → RegExp for no_touch/when patterns.
// Supports **, *, ? and the segment negation !(a|b).
export function globToRegex(glob) {
  const segments = glob.split('/').map(seg => {
    if (seg === '**') return ' GLOBSTAR '
    let out = ''
    for (let i = 0; i < seg.length; i++) {
      if (seg.startsWith('!(', i)) {
        const end = seg.indexOf(')', i)
        const alternatives = seg.slice(i + 2, end).split('|').map(escapeRe).join('|')
        out += `(?!(?:${alternatives})(?:/|$))[^/]+` // anchor to segment end, not string end
        i = end
      } else if (seg[i] === '*') out += '[^/]*'
      else if (seg[i] === '?') out += '[^/]'
      else out += escapeRe(seg[i])
    }
    return out
  })
  let pattern = segments
    .join('/')
    .replaceAll(' GLOBSTAR /', '(?:[^/]+/)*')
    .replaceAll(' GLOBSTAR ', '.*')
  return new RegExp(`^${pattern}$`)
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function matchesAny(file, globs) {
  return (globs || []).some(g => globToRegex(g).test(file))
}
