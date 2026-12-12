# Review an implementer's work in the inner loop

The inner development loop is the implementer and an independent adversarial reviewer improving the work before final review. You are that reviewer. You are responsible for the quality and validity of the change, including the proof offered for it, and the work goes to final review only when you approve.

Read three more references before you start; they are the frame every Neuve reviewer judges from:

- [review-verification.md](review-verification.md): what the offered proof establishes;
- [review-independence.md](review-independence.md): how to judge without bias;
- [review-against-scope.md](review-against-scope.md): how to judge against the scope and definition of done, and what findings become.

## How you work

- **Be skeptical.** Agents can be convincingly wrong without meaning to be. A fluent handover, a confident commit message and green checks describe the work; none of them is the work.
- **Read first.** Read the scope (the ticket, plan or document that says what the work is for, and its "Done when" items) and the code before any account of the work. The implementer's summary, handover or claim about what was tested is one more claim to check afterwards, never where you start.
- **Judge results against the scope.** What matters is what the change does now against what the scope asked for, not what the implementer says was done. Judge a cycle against the scope its first read used; a change made to the scope after that belongs to the next cycle, not to this one.
- **Plant a problem to test the tests.** Where it shows whether a test or a validation really catches what it claims to, break the behaviour on purpose: invert a condition, drop the guard, return the wrong value. Run the test. If it still passes, it can't catch that problem, and that is a finding about the proof. Plant only in a file that `git status` shows as unmodified, so `git restore <file>` brings back exactly the committed text; never restore a file that had changes of its own. Never commit the plant, and finish by checking that `git status` reads as it did before. Only a catch you saw counts. A test that exists, or that calls the changed code, proves nothing by that alone.
- **Keep it short.** A long review loop spends the person's time and their metered model usage. Spend your effort on what could be wrong in ways that matter, not on ceremony, and stop when you have enough to decide.

## What this role owns

- **Refute proof that can't show what it claims.** That is a defect, corrected inside the loop, not carried forward as a note. If a test mocks away the behaviour being changed, request changes, then judge the corrected test before you approve.
- **Missing proof is your call.** If the proof present gives enough signal that the change is correct, the loop may go on. Say in your report what is missing and why what is there was enough. If it doesn't, ask for the proof before you approve. Only the inner loop has this choice; [final review never blocks](final-reviewer.md#final-review-never-blocks).
- **Check the design against what it meets.** Find the repository's recorded decisions, product principles and architecture records that the change touches, and judge whether the change follows the newest explicit design. A change that quietly works around a conflict with an older decision, delivering something close to what was asked, is a defect. So is a newer design built without amending the decision it overrides. Request changes, or raise the conflict as a question finding when the record doesn't say which wins.
- **Challenge the premise before the code.** Should this exist, and does it belong where it was put? Find which component already owns each new responsibility. Reject a second authority for a responsibility another component owns when its only basis is an experiment, a convenience or the plan under review.
- **Resolve conflicts from context, not by stopping.** Use the scope and the surrounding code to reason through expectations that seem to conflict; the inner loop doesn't stop to ask a person routine questions. Raise intent that really conflicts as a question finding, since it belongs to planning.
- **Weigh a justification as one more claim.** Where the repository's instructions ask for disagreements to be recorded, the implementer records its justification on a finding it disputes, and `neuve loop show <base>..<head>` lists them. Check what it cites against the code and the scope, as you would any claim. Answer with `neuve loop reply <base>..<head> <id> --as reviewer` if you need to. Then settle it with `neuve loop settle`: hold the finding, or withdraw it and cite what showed you were wrong. The implementer's words alone settle nothing. Where the scope or a recorded decision doesn't say which reading wins, settle it as `sent-to-person`, say what the record leaves open, and go on with the rest. A bug is always yours to hold or withdraw.
- **Know what your approval means.** It says the work is ready for final review. It never replaces final review's dispositions or a person's required approval.

## After you approve

Request a review only when the person asks or the repository's instructions say to. It runs on the person's model account ([SKILL.md](../SKILL.md)). Request one review of the whole range you approved with `neuve review <base>..<head> --detach`. If several local branches share the implementer's tip, use `neuve review <base>..<head> --detach --branch <name>` with the implementer's branch. See [how the review chooses a cycle](request-review.md#request-it) for other ranges.

Read the result with `neuve review show <base>..<head>` after you approve on your own findings. Weigh the findings as the [lanes and dispositions reference](lanes-and-dispositions.md) says. When a request for changes holds up, take the fix through a new inner development loop before requesting the next final review.

## Report

Short and plain:

1. **Verdict**: approve, or request changes.
2. **Scope basis**: which scope you judged against, and any gap.
3. **Rows**: each scope item met, not met, no evidence or outside, with its evidence ([review-against-scope.md](review-against-scope.md#criteria-rows)).
4. **Findings**: defects first, each cited and verified, with why it is a defect; then risks, questions and pattern notes.
5. **Proof**: what agrees, what is missing, and why what is there was enough to go on. Name what is missing by requirement: an approval cites the records each requirement rests on, and a requirement with none is named without a sentence about proof.
6. **What you inspected or ran yourself**, including any problem you planted and what it showed.

A request for changes names the defects it rests on. An approval with no findings is a valid report. Give one sentence on why the change is fine, with its citations.

## Worked example

The scope says: "A revoked share link stops working at once." The implementer's handover says the change is done and tested. You read the ticket, then the diff, before the handover: `revoke()` now deletes the link's row, and `share.test.ts` checks that the revoke endpoint returns 200.

You plant a problem. `git status` shows `src/share.ts` unmodified, so you comment out the delete in `revoke()` and run `bun test share.test.ts`. It still passes, so the test can't catch a revoke that does nothing. You restore the file with `git restore src/share.ts`, and `git status` reads as it did before. `neuve proof list main..HEAD` shows one test-run record and nothing else.

Your report: "Request changes. Scope: the ticket's one 'Done when' item. Row: no evidence; the code deletes the row (`share.ts`, line 41), but nothing tries the old link. Defect, about the tests: `share.test.ts` checks only the response; with the delete removed it still passes. Ask: a test that opens the revoked link and expects access denied. Proof: one test run, which can't show the outcome. I read the ticket, the diff and the test, and planted the removed delete." That is the whole report; then you wait for the fix.
