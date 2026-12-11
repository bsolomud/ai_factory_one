---
run: __RUN__
stage: __STAGE__
status: draft
# The proof ledger — machine-read by ac_proofs (gate). One entry per acceptance
# criterion: the test you WATCHED go red without the fix, and exactly what you
# broke to make it red. A green suite proves the tests pass; only a test that has
# been seen to fail proves it would notice the bug coming back.
#   proofs:
#     - { ac: 1, test: 'spec/x_spec.rb:41', mutation: 'reverted the guard at app/x.rb:22' }
# proof_stamp comes from 'pipeline proof-stamp', run right after the last proof.
# It hashes the plan's '## Affected files', so the ledger EXPIRES the moment the
# code under test changes — which is what stops a fix round from inheriting an
# earlier round's proof.
proofs: []
proof_stamp:
---

# Test Report — __RUN__: <!-- the task in one plain line — same as the plan's title -->

<!-- Above '# Pipeline details': for a person, one screen, plain words
     (machine-checked: human_part, plain_language). -->

## What we checked
<!-- 3–6 sentences or short bullets. Which behaviours now have a test that
     fails without the change and passes with it — in product words ("the
     reset email's button", not a spec path). What is NOT covered by a test
     and has to be checked by hand, and how. Say plainly whether anything was
     left out. -->

## Questions for you
<!-- ONLY if a gap needs the developer's call ("OK to ship without a test for
     X?"). Delete otherwise. -->

# Pipeline details

## Coverage audit
<!-- A table, one row per changed file. Columns: File | Tests | Gaps.
     Tests = its spec(s) via the profile's test layout; Gaps = changed
     branches/paths lacking coverage (or "—").
     | File | Tests | Gaps |
     |------|-------|------|
     | `app/x.rb` | `spec/x_spec.rb` | none / what's uncovered | -->

## Risk-to-test map
<!-- A table, one row per plan risk AND one per acceptance criterion.
     Columns: Risk | Test | Coverage. EVERY risk from the plan's '## Risks'
     appears here, and EVERY acceptance criterion referenced by id as AC#<n>
     (machine-checked: ac_traceability blocks on any AC#<n> missing from this
     map and from '## Deferred'). Coverage is 'covered' /
     'not tested because X' / 'n/a'. Nothing silently dropped.
     | Risk | Test | Coverage |
     |------|------|----------|
     | plan risk (same wording) | the test that pins it | covered |
     | AC#1 — what must be true | the test that proves it | covered | -->

## Input classes
<!-- ONLY when the profile declares guards.patterns and the change adds a line
     that matches (guard_classes lists them). One row per MEMBER of the class a
     guard must cover. Class: named from its source — the library's error
     superclass, the full key family, the lookup chain, every input shape the
     framework accepts, an absent record, a size over the store's limit.
     Proof: the test covering that member, in backticks, or
     'not reachable: `<read-only search>` = <lines it prints>' (re-run at REVIEW).
     Delete the section when no guard was added.
     | Guard | Class | Member | Proof |
     |-------|-------|--------|-------|
     | `app/x.rb:41` | every error the client raises | timeout | `spec/x_spec.rb:12` |
     | `app/x.rb:41` | every error the client raises | certificate failure | not reachable: `git grep -n verify_mode -- app lib` = 0 | -->

## Added tests
<!-- Tests written/extended in this stage. Only green tests are presented. -->

## Ran the change
<!-- Only when the repo can run a change (profile 'verify' command or a bound
     verify skill; machine-checked: verify_ran). The app was started and the
     change driven like a user would — tests can pass while the feature is
     broken. One row per acceptance criterion or user-visible path.
     | Scenario | How I ran it | What I saw |
     |----------|--------------|------------|
     | AC#1 — the new greeting shows | `<verify command>` / skill step 2 | page shows "Hello" |
     Could not run it? One line instead: 'Not run: <why>' — it reaches the PR.
     Delete the section when the repo has no way to run a change. -->

## Base health
<!-- Only for a run stacked on a branch other than the trunk, and required
     when 'pipeline base-health' says RED (machine-checked: base_health): each
     failing test that also fails on the base, with the base's CI link — "base
     red", not this change. Delete the section on a trunk-based run. -->

## Deferred
<!-- Edge cases deferred at the gate — recorded, not dropped. 'None.' if none. -->
