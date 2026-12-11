import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { humanPart, sections } from './artifacts.js'
import { diffBase, isTestFile, matchesAny } from './profile.js'

// Claims the change itself writes down. A code comment, a doc sentence or a
// user-visible message is read later as a fact about the code, and no gate
// checked them: in the pilot retro, five reviewer comments in two PRs were
// sentences of this kind that said more than the code does ("every branch
// repeats the lookup", "ignores any body it cannot store", a note saying a
// record was updated when, in one account state, it was not) — two merged
// unfixed. The test report's untested claims are covered by untested_claims;
// these are the claims nobody listed.
//
// A claim here is an ADDED line that is a comment, a doc line or a message
// line, and that carries a universal or outcome word. Tests are excluded:
// a test's description is proved by the test.

const UNIVERSAL = /\b(any|every|all|each|never|always|only|same|cannot|can't|none|no longer|guarantee[sd]?|ensures?|updated|is the only)\b/i

const DOC_GLOBS = ['**/*.md', '**/*.rst', '**/*.adoc', 'doc/**', 'docs/**']
const MESSAGE_GLOBS = ['config/locales/**', 'locales/**', '**/locales/**', '**/*.po', '**/i18n/**']

// Comment syntax by extension; the line must START with the marker.
const COMMENT = [
  [/\.(rb|rake|py|sh|bash|zsh|ya?ml|toml|coffee|pl|r|ex|exs|tf|conf|gemspec)$|(^|\/)(Gemfile|Rakefile|Dockerfile|Makefile)$/i, /^\s*#(?!!)/],
  [/\.(js|mjs|cjs|ts|tsx|jsx|java|kt|go|rs|c|h|cc|cpp|cs|php|swift|scala|scss|less|css|dart|vue|svelte)$/i, /^\s*(\/\/|\/\*|\*(?!\/))/],
  [/\.haml$/i, /^\s*(-#|\/)/],
  [/\.(erb|eex)$/i, /<%#/],
  [/\.slim$/i, /^\s*\/(?!\/)/],
  [/\.sql$/i, /^\s*--/],
  [/\.(html|htm|xml|svg)$/i, /<!--/]
]

const run = (repoDir, args) => {
  try { return execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', maxBuffer: 1 << 28 }) } catch { return '' }
}

// Added lines vs `base`, with their new line numbers; untracked files that
// were not there when the run began count as wholly added.
export function addedLines(repoDir, base, ambient) {
  const out = []
  let file = null
  let line = 0
  for (const l of run(repoDir, ['diff', '-U0', '--no-color', '--no-ext-diff', diffBase(repoDir, base)]).split('\n')) {
    if (l.startsWith('+++ ')) { file = l === '+++ /dev/null' ? null : l.slice(6); continue }
    const hunk = l.match(/^@@ -\S+ \+(\d+)(?:,\d+)? @@/)
    if (hunk) { line = Number(hunk[1]); continue }
    if (file && l.startsWith('+') && !l.startsWith('+++')) { out.push({ file, line, text: l.slice(1) }); line++ }
  }
  for (const f of run(repoDir, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)) {
    if (ambient.has(f)) continue
    let text
    try { text = fs.readFileSync(path.join(repoDir, f), 'utf8') } catch { continue }
    if (text.includes('\0')) continue
    text.split('\n').forEach((t, i) => out.push({ file: f, line: i + 1, text: t }))
  }
  return out
}

export function writtenClaims(repoDir, base, profile = {}, ambient = new Set()) {
  const docs = profile?.claims?.doc_globs || DOC_GLOBS
  const messages = profile?.claims?.message_globs || MESSAGE_GLOBS
  return addedLines(repoDir, base, ambient).filter(({ file, text }) => {
    if (!text.trim() || !UNIVERSAL.test(text) || isTestFile(file, profile)) return false
    if (matchesAny(file, docs) || matchesAny(file, messages)) return true
    const syntax = COMMENT.find(([ext]) => ext.test(file))
    return Boolean(syntax && syntax[1].test(text))
  }).map(c => ({ ...c, text: c.text.trim() }))
}

// The PR description makes claims too, and it is no diff line: in one retro
// batch seven PRs carried a sentence in the body that the code did not back —
// "timing is unchanged" on a path that now waited twice, "being fixed
// elsewhere, a PR is open there" with no such PR, a cache refresh no reader
// keys on. So the draft's own sentences are read the same way, with the words
// descriptions lean on added to the list.
const DESCRIPTION = /\b(unchanged|fix(es|ed)?|closes?|live|open|refresh(es|ed)?|affects?|already)\b/i

// A claim about work OUTSIDE the repo: nothing here can prove it, so it needs
// the link and the read command that showed it.
const ELSEWHERE = /\b(fixed|handled|tracked|covered|addressed|done) (elsewhere|separately|in (a|another) (pr|pull request|ticket|repo))\b|\b(pr|pull request|ticket|issue) (is|was|has been) (open|opened|filed|created|raised)\b|\b(ticket|issue|pr|pull request) exists\b/i

export function draftClaims(body, names) {
  const human = sections(humanPart(body).human)
  const out = []
  for (const name of names) {
    let fenced = false
    for (const raw of String(human[name] ?? '').split('\n')) {
      if (/^\s*(```|~~~)/.test(raw)) { fenced = !fenced; continue }
      const text = raw.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '').trim()
      // 'None.' is a section saying it has nothing to say, not a claim.
      if (fenced || !text || /^[#|>]/.test(text) || /^none\b[\s.]*$/i.test(text)) continue
      if (!UNIVERSAL.test(text) && !DESCRIPTION.test(text) && !ELSEWHERE.test(text)) continue
      out.push({ section: name, text, elsewhere: ELSEWHERE.test(text) })
    }
  }
  return out
}

// `path:12` or `path:10-40` — the lines a row of '## Claims written' covers.
export function claimRef(cell) {
  const m = String(cell).replace(/`/g, '').trim().match(/^(.+?):(\d+)(?:\s*[-–]\s*(\d+))?$/)
  return m ? { file: m[1].trim(), from: Number(m[2]), to: Number(m[3] || m[2]) } : null
}
