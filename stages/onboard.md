# Stage: ONBOARD (run any time — `/pipeline onboard` re-onboards)

Make this repository pipeline-ready WITHOUT writing anything into it. The
result is a developer-confirmed `profile.yml` in the pipeline home
(`profile_path` from the `pipeline onboard` output). Re-onboarding is the
normal way to change behavior for a repo: prefill everything from
`existing_profile`, show current values, ask what to change — NEVER silently
drop a previous answer.

## Inputs
1. The `pipeline onboard` JSON: `candidates` (mechanically scanned repo
   skills, commands, agent docs, knowledge dirs), `existing_profile`,
   `reonboarding`.
2. The repository: build/dependency manifests, linter/test configs, CI
   config, docs.
3. The developer — this stage is an interview.

## Procedure

### 1. Analyze how to work with the repo
From manifests and configs, propose the repo's lint / targeted-test / hook
commands with the evidence file for each. **Verify each with the cheapest
check that still proves it resolves** — never a full analysis run on real
files (that toolchain boot, not the single file, is what makes onboarding
slow):

- **Linters / formatters** — a config-parse check: invoke the tool in a mode
  that loads the repo's config but analyzes nothing (e.g. "list target files"
  or "print resolved config"). Catches a missing tool, an unresolvable runner,
  AND a broken lint config. Record `verified: config`.
- **Test runners** — a version/liveness flag, which skips the expensive
  app/framework boot. Proves the tool is installed and the runner resolves, but
  NOT that test-time config loads. Record `verified: liveness`.
- **Hooks / other** — a version or help flag (liveness). Record
  `verified: liveness`.

A check that fails means the command does not enter the profile. If the
developer wants full certainty for a specific command, run it once for real
scoped to one file and record `verified: executed`. The `verified:` tier is
stored on each command (step 4) so the profile stays honest about what was
actually proven — liveness is not the same guarantee as a real run.

### 2. Skill binding — the core question
For each pipeline capability that has built-in behavior — **plan, review,
test, ci, knowledge, verify** — check `candidates` for a repo-local equivalent
(e.g. a repo review skill vs the pipeline's built-in reviewer). The built-in
behind each capability: plan/test → the stage runbook's own procedure;
review → the review runbook's built-in passes; **ci → the `ci-triage`
skill**; knowledge → the pipeline's learned-facts store; verify → none (a
repo skill that starts the app and drives it — a browser, a simulator, an API
harness — is the only source; no built-in can know how this app runs). Present a
table: capability | repo asset found | built-in equivalent. Then ask the
developer to choose ONE binding mode:

1. **Use all from repo** — wherever a repo asset exists, it wins; built-ins
   only fill the gaps.
2. **Replace all (use ai_factory_one)** — built-ins everywhere; repo assets
   ignored.
3. **Decide per skill** — go through the table one row at a time:
   `use repo` / `use built-in` / `use both` (repo asset runs first, built-in
   pass on top).

Record every binding in the profile with a content hash (get it from
`pipeline hash <path> --repo <slug>` — it hashes the file as committed on the
base branch, where staleness is judged, not the checkout) so edits to a bound asset trigger
`PROFILE_STALE` on the next run — the developer is asked to re-confirm, not
silently bypassed.

### 3. Interview — repo facts only
Base branch, branch/PR naming, canonical command when several exist,
`no_touch` paths, test layout mapping. Also ask for an optional
`commands.worktree_setup`: the command(s) that make a fresh checkout of this
repo runnable (dependency install, config copy) — used when a run gets its own
worktree for parallel tickets; leave empty if the developer prefers to set
worktrees up by hand. A worktree run gets its own environment number
(1..15, `worktree_env_max` to change): use `{env_number}` in `worktree_setup`,
`env_checks` and test commands, or read `PIPELINE_ENV_NUMBER`, to give each
run its own test database instead of sharing the main checkout's. When the repo has files whose names carry an ordered
key that must be unique across branches (a migrations directory, numbered
changelogs), propose `keyed_files: [{ glob, key }]` — `key` a regex on the file
name whose first group is the key; the PR and CI gates check new ones against
the base tip. When a `no_touch` path is something a command writes rather than
a person (a schema dump, generated API docs, a lockfile), ask what it is rebuilt
from and propose `generated: [{ path, from }]` beside the `no_touch` rule —
`path` a glob of the outputs, `from` the glob(s) of their inputs. The output
may then change in a change that also changes an input; a hand edit stays
refused. Without it, every change that legitimately rebuilds the file is
blocked. Propose `guards: { patterns, failure_patterns }` for the stack: regexes
that match a line of code which decides what input gets through — rescue and
catch clauses, allow / deny / filter / permit lists, fallback flags, lookups
that raise when the record is missing, scoping calls — and, as
`failure_patterns`, the subset that turns a failure into a skip, a retry or an
empty result. TEST and REVIEW then ask, for every such line a change adds,
which inputs of its kind it covers; with none declared nothing is asked. Start
narrow: a pattern that matches half the codebase is turned off within a week.
Prefill from detection (and from `existing_profile` when
re-onboarding). Never ask about task-tracker access here.

Ask how a change is **run**, not just tested: `commands.verify` — one fast,
reliable command that starts the app (or the service, or the CLI) and drives
a smoke scenario, exiting non-zero when it breaks. The TEST gate runs it, and
QA records what the running app showed. When running the app needs an agent
(clicking through a browser, a simulator), bind a repo `verify` skill instead,
or as well. Leave both empty if the developer has none — tests still run; the
gate only notes that nothing ran the change. A slow or flaky verify does more
harm than none: an agent learns to re-run it instead of fixing the code.

Ask whether files beyond the defaults hold rules an agent reviews by
(`AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `.claude/rules/`, and every bound
skill are already covered) — list them as `review_rules:` globs. The review
reads all of them as they are on the base, so a change cannot rewrite its own
rules.

Also ask for `commands.env_checks` — the cheap commands that prove a checkout
can actually RUN this repo, each optionally carrying `name:` and `fix:`:

```yaml
env_checks:
  - { name: "built assets present", run: "<cheap existence/build check>", fix: "<the command that repairs it>" }
```

These answer a different question from `worktree_setup`, which says how to
prepare a tree: `env_checks` says whether a tree is prepared *now*. Ask the
developer what has bitten them in a fresh checkout — missing generated config, a
database that was never loaded, build output that is gitignored. Every one of
those first announces itself as a failing test deep inside a stage, where it
reads as a broken change; `pipeline doctor --env` turns it into one line before
any code is written. Leave empty if the developer has nothing to name.

### 4. Write the profile
`profile.yml` at `profile_path`, with: `commands` slots (each command entry
carries a `verified:` tier — `config` | `liveness` | `executed` — from step 1;
an empty slot = recorded honestly, checks become UNVERIFIED), `test_layout`,
`conventions`, `no_touch`, `generated`, `guards` and `keyed_files` when proposed, `bindings` (mode +
per-capability source/path/sha), and `evidence_hashes` for the files detection relied on (`pipeline hash` again).

### 5. Confirm
Show the developer the full profile and wait for explicit confirmation —
wrong bindings get fixed once here instead of poisoning every later stage.
Then re-run `pipeline status` to prove the profile loads (and registers the
repo for any-folder use), and `pipeline doctor --env` to prove the checkout can
run what the profile claims.

### 6. Offer the permission rules the profile implies
Run `pipeline permissions`. It derives one host allow-rule per verified command
in the profile — the commands every run of this repo was always going to execute
— and writes NOTHING. Show the list and ask whether to apply it: on an explicit
yes, `pipeline permissions --merge`. The alternative is a prompt on every lint
and test invocation for the life of the repo, which is how developers end up
approving without reading. Widening what runs unattended is the developer's
call, so it is asked once, here, with the exact rules on screen.

## Re-sync flow (PROFILE_STALE)

A hash mismatch on bound assets or evidence files means something changed on
disk since the profile was confirmed — NOT that the choices are wrong. The
re-sync is proportional, never a full re-onboard:

1. Identify exactly which hashes moved (the CLI's stale report names them).
2. Re-hash only those paths (`pipeline hash <paths> --repo <slug>`) and look
   at what actually changed in each.
3. Re-verify only the commands whose evidence changed, at their recorded
   `verified:` tier (config-parse for linters, liveness for runners) — never
   re-verify untouched commands.
4. Update the moved hashes in the profile and append ONE dated line to the
   profile's re-sync notes: `re-synced <date>: <paths>; choices unchanged`
   (or what changed).
5. Change a binding or command CHOICE only if the developer asks — a re-sync
   that silently alters choices is a bug. If the change looks like it should
   alter a choice (e.g. a bound skill was deleted), ask.

## Done when
The developer confirmed the profile and `pipeline status` answers
NO_ACTIVE_RUN (or ACTIVE_RUN) instead of NO_PROFILE. Tell them: `/pipeline
start <task>` begins work; `/pipeline onboard` any time to change these
choices.
