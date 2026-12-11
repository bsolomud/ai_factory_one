# Procedure: PR feedback (off-FSM — reviewer comments on the run's PR)

NOT a pipeline stage: no `advance`, no gate of its own. This is the triage
procedure for human review comments on the open PR. You classify and propose;
the developer decides per comment; accepted changes are executed through the
FSM's sanctioned rework path (`pipeline reopen` → re-advance through the
gates). This artifact records the round so feedback never reads as a clean run.

## Inputs
1. **Every ask on the PR since the last round, wherever it was written** —
   unresolved threads, AND the body of every review (an approval's body
   included), AND conversation comments, automated reviewers' too.
   `pipeline round open pr` fetches them, splits each body into its asks, and
   prints them as `asks` with ids (A1, A2 …) and ready `comment_rows`. In one
   batch 16 of 59 valid asks sat outside the threads; three merged with no
   reply and no ticket. If the code host cannot be asked, the command says so:
   fetch them by hand, or ask the developer to paste them.
2. The branch diff, `artifacts/01-context.md` (scope + acceptance criteria),
   `artifacts/02-plan.md` (the decisions reviewers may be challenging).

## Output
`artifacts/09-pr-feedback.md`, one round per feedback batch, from the matching
template in `templates/`. Above the `# Pipeline details` line, for the
developer: What reviewers want and Questions for you (the decisions this
round needs). Below it: Comments, Replies, Outcome.

## Procedure — verify, then classify; never assume the reviewer is right
- **Open the round first**: `pipeline round open pr --ref <PR>` (the PR is
  `pr` in `pipeline status`). This batch of
  comments IS the number the whole pipeline is trying to drive to ≤2, and until
  the ledger existed it was the one number nobody recorded — runs that took two
  reviewer rounds still reported a median of 0 corrections.
- Read every unresolved thread. Check each claim against the actual code and
  diff before classifying — reviewers misread diffs too.
- Classify each comment with evidence:
  - **code-change** — correct, needs code: propose the exact change.
  - **design-change** — invalidates a plan decision: name the decision and
    what would replace it (this implies reopening PLAN, not just IMPLEMENT).
  - **answer-only** — a question or discussion: draft the reply, no rework.
  - **out-of-scope** — real, but beyond this run's acceptance criteria:
    propose a follow-up ticket, never silent scope creep.
  - **disputed** — you believe the reviewer is mistaken: draft the
    counter-argument with evidence; the developer arbitrates.
- Fill `## Comments` as a table, one row per ask (paste `comment_rows`), with
  the proposed action.
- **Every ask gets an answer before the round closes** (`round close` checks
  the `## Outcome` table: Ask | Outcome | Reference). `fixed` — the commit;
  `accepted` — the stage the run reopens to; `refuted` — the reply (its link,
  or where the draft is); `deferred` — a tracker key or link, or `no ticket`
  when the developer picked that (offer it as a pick, never assume it);
  `not-an-ask` — why. A deferral that is only a sentence in the PR is refused.
- **Record every comment as a finding**, whatever its class:
  `pipeline finding --class <coupling|population|proof|correctness|style|scope|other>
  --missed-by <probe name | none> --summary "<one line>" [--accepted|--rejected]`.
  Answer `missed_by` honestly and specifically: it names the search that would
  have surfaced this before the PR existed, and SCRIBE is required to leave the
  repo with a probe of that name. This is the entire mechanism by which a
  reviewer's finding stops being free knowledge for the reviewer alone. Close
  the round (`pipeline round close`) once the developer has decided every row.

## Rework rigor — the rule this procedure exists to enforce
Measured on two pilot PRs: 23 reviewer findings, **12 of them on code written to
fix the other 11**. The first round would have been the last if the fixes had
not carried new defects. A fix is a change like any other, and it is produced
under worse conditions than the original code: no plan, no coupling analysis, no
blind review, and a review comment standing in as a spec that is narrower than
the truth. Treat an accepted comment as a small change that earns the same
machinery, not as an edit:
- **Never batch nits with blockers.** In a pilot PR a round-1 nit ("name the
  record via its global id") was fixed alongside the blockers, and its fix was
  the round-2 correctness bug. Nits ride through on the blockers' attention.
- **Each accepted `code-change` gets a `## Coupling` row** in the review
  artifact before it is implemented — who else writes/reads what this touches.
  A one-line fix has a blast radius; that is precisely how it stays unmeasured.
- **Re-prove, never re-stamp.** A fix inside the plan's `## Affected files`
  expires the proof ledger, and `ac_proofs` will block until the proofs are
  re-run. That gate is the whole defense against a later fix silently making an
  earlier round's test non-load-bearing — which is a thing that happened.
- **Reopen to PLAN, not IMPLEMENT, when the fix changes a decision.** A
  `design-change` that re-enters at IMPLEMENT skips the critic and the coupling
  ledger, which are the two stages that would have caught it.
- **Refresh the PR body after the rework.** When the round changed code, the
  re-run PR stage re-renders the draft for the code as it now is: what this
  round changed, any question it resolved removed, and a **QA re-check** list
  in Testing notes naming what a tester must try again. Publish it and run
  `pipeline pr-opened` again — `pr_body_current` blocks the CI gate until then.
  A pilot PR kept a resolved question and lacked the re-check its new code needed.
- **The round comes before the fix.** On a closed run's branch the guard holds
  `git push` while the PR carries review comments newer than the last feedback
  round and no round is open. Open the round, then fix. A push that answers no
  comment (a base merge, a CI retry) goes through on a recorded reason:
  `pipeline round waive --reason "<why>"`.
- **Fixes made outside this procedure still count.** If the developer already
  committed review fixes in a plain session (`pipeline doctor` lists PRs that
  moved after their run closed; the guard says so on commit), open the round
  now. `round open pr` lists those commits as `late_commits`, and
  `round close` is refused until each one has what a fix inside a round gets:
  a row in this artifact's `## Late commits` (Commit | Evidence command | Hits
  | Disposition — the gate re-runs the command, as for any Coupling row), and a
  proof ledger re-proved and re-stamped against the code as it is now. Keep
  the round open until then; refresh the PR body as well. Two pilot PRs took
  every post-PR fix that way, and that is where their later findings came from.
- Draft replies (verbatim, ready to post) for answer-only and disputed rows.
- On a later round: archive the prior round's Comments / Replies / Outcome
  into `## History` under a collapsed `<details>` block; keep the sections
  above reflecting the CURRENT round.

## Done when
Artifact written for this round; summary returned INCLUDING one verdict line
per comment (# · class · proposed action) — the developer decides per comment
from that summary. Do NOT reopen anything, do NOT edit the repo, do NOT post
replies or resolve threads: execution happens only after the developer's
per-comment decisions, per the dispatcher flow.
