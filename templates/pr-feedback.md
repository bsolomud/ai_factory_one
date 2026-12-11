---
run: __RUN__
stage: __STAGE__
status: draft
---

# PR Feedback — __RUN__: <!-- the task in one plain line — same as the plan's title -->

<!-- Above '# Pipeline details': for a person, one screen, plain words
     (machine-checked: human_part, plain_language). This file accumulates
     across feedback rounds — the half above describes the LATEST round;
     superseded rounds live in '## History'. -->

## What reviewers want
<!-- One bullet per reviewer comment, in plain words: what they asked for,
     whether they are right, and what you propose (change it / answer them /
     push back). The developer decides each — write it so they can decide
     from this list alone. -->

## Questions for you
<!-- The decisions this round needs: "accept 1 and 2, reject 3 — agree?"
     Always present here; the developer's call is the point of this gate. -->

# Pipeline details

## Comments
<!-- One row per ask THIS round — paste the comment_rows 'pipeline round open pr'
     printed (threads, review bodies, conversation comments), keep their ids.
     Verify each claim against the code before classifying. Class: code-change / design-change /
     answer-only / out-of-scope / disputed.
     | # | Author · location | Comment (gist) | Class | Proposed action |
     |---|-------------------|----------------|-------|-----------------|
     | A1 | @rev · app/x.rb:42 | "…" | code-change | change X to Y (reopen IMPLEMENT) | -->

## Replies
<!-- Drafted replies for answer-only and disputed rows — verbatim, ready to
     post. NEVER posted before the developer approves them; disputed rows are
     the developer's call. -->

## Outcome
<!-- One row per ask id, decided before 'pipeline round close' (it checks):
     fixed — the commit · accepted — the stage the run reopens to · refuted —
     the reply (its link, or where the draft is) · deferred — a tracker key or
     link, or 'no ticket' when the developer picked that · not-an-ask — why.
     | Ask | Outcome | Reference |
     |-----|---------|-----------|
     | A1 | accepted | reopen IMPLEMENT |
     | A2 | deferred | PROJ-123 |
     | A3 | refuted | reply 1 in '## Replies' | -->

## Late commits
<!-- ONLY when 'pipeline round open pr' printed late_commits: fixes committed
     before this round was opened. One row or more per commit, the first cell
     starting with its hash. The evidence command is a read-only search
     (git grep / grep / rg) for who else writes or reads what the commit
     touched; Hits is the number of lines it prints. 'pipeline round close'
     re-runs every row and is refused while a late commit has none. Delete the
     section when no commit was late.
     | Commit | Evidence command | Hits | Disposition |
     |--------|------------------|------|-------------|
     | `1a2b3c4d5e6` | `git grep -n notify_mode -- app lib` | 3 | 2 reads (safe), 1 sibling writer — same gap, fixed in this round | -->

## History
<!-- Append-only archive of superseded ROUNDS. Empty until round 2. Move the
     prior round's Comments / Replies / Outcome here under a collapsed
     <details> block; keep the sections above reflecting the CURRENT round.
     <details><summary>Round 1 — YYYY-MM-DD · <outcome></summary>

     …the full prior-round content, verbatim…
     </details> -->
