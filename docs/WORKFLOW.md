# Workflow

How the agent team turns Kirill's requests into merged, deployed changes.

## Roles

| Role | Where it runs | Model | Responsibility |
| --- | --- | --- | --- |
| Coordinator | The session Kirill is talking to | Opus | Triages issues, keeps the backlog in GitHub issues, picks the next task, enforces the bug gate, reports to Kirill |
| architect | Subagent | Opus | Design notes before code; RULES.md and LEGACY_MAP.md |
| implementer | Subagent | Sonnet | Code and tests for a settled task |
| reviewer | Subagent + Claude review in CI | Opus | Verdict on every diff; weekly sanity sweep |
| security-auditor | Subagent + weekly scheduled task | Opus | Security review and audit |
| scout | Subagent | Haiku | Lookups, test runs, doc chores |

Subagent definitions: .claude/agents/. Cloud threads load them from the repository; they do not apply
hooks or permission rules from .claude/settings.json, so anything mandatory lives in CI.

## Labels

`bug`, `P0`, `P1`, `P2`, `P3`, `feature`, `security`, `needs-decision`, `spec`, `chore` — defined in
.github/labels.json and synced by the "Sync labels" workflow.

- P0: wrong deduction numbers, data loss, security. P1: wrong classification or broken main flow.
  P2: minor. P3: seen only on invented data.
- **P0 and P1 need a case from real data or ordinary use** (D-109): the full private dataset shows it, or a user
  gets there with the app's own buttons on a day like those in the dataset. A synthetic or random day alone makes a
  P3, however wrong its miles are. Data loss and security are exempt from this test. A bug report says how
  often real data has the case; "not checked" is not enough for P0 or P1.
- P3 bugs stay open and are not picked up one by one. One is raised when real data or Kirill shows the case. Several with
  one cause are settled by one design, not by one fix each.
- `needs-decision`: a question waiting for Kirill. Agents never guess the answer, but work that does
  not depend on it goes ahead.

## Where tasks come from

- **Kirill** describes a task or a bug in a chat with an agent, in Russian, and the agent files the issue
  in English. He can also file one from the GitHub app; the agent that picks it up rewrites it in English.
- **The coordinator** turns a roadmap phase into issues when the previous phase's gate passes.
- **Agents during work.** The reviewer and the security auditor file the bugs they find, the architect
  splits a large task into follow-up issues, and anyone who finds a problem outside the current task files
  an issue instead of fixing it in the same PR. A bug seen only on invented data (P3) that the PR did not cause is
  added to the open issue on the same cause, or named in the review, and gets no issue of its own.
- **Dependabot** opens dependency update PRs, labeled `chore`.

GitHub numbers issues and pull requests in one sequence, so issue numbers skip those taken by PRs.

## A task from start to merge

1. **Issue.** Filed from one of the sources above, using the Task or Bug template. Bugs get a priority
   label.
2. **Triage.** The coordinator checks the bug gate, adds labels, and decides whether design is needed.
3. **Design** (non-trivial tasks): the architect writes docs/design/NNNN-title.md and updates RULES.md.
   Anything that changes user-visible behavior or a decision goes to Kirill as `needs-decision`.
4. **Implementation** on a branch named after the issue (`fix/12-short-name`, `feat/15-short-name`):
   test first, minimum code, `npm run check`, small Conventional Commits.
   When the pipeline changes (src/core), also run `npm run compare -- <tripsheet-fixtures>`, and put its counts in the
   PR: how many rows and questions of the full real dataset changed, and why. "No row changed" is an answer too: say then
   why the change is still worth it. PRs are public, so miles go in only as a difference rounded to whole miles, and only
   when 20 rows or more changed; tell Kirill the rest in the chat. The Golden workflow prints the counts on every PR. The dataset holds no
   saved answers, so for a change to what an answer does, say that the totals cannot show it.
   For distances from the road map (DIST-12) add `--map <file>`, with a file that `node scripts/road-map.mjs <tripsheet-fixtures> <file>`
   wrote outside this repository.
5. **Review.** The reviewer subagent reviews the diff locally; fix what it finds before opening the PR.
6. **Pull request** using the template, linked to the issue (`Closes #N`). CI, Feature gate and the
   Claude review run automatically.
7. **Merge.** Required checks: CI and Feature gate. With the reviewer's approval, enable auto-merge.
   Pages deploys main automatically, unless the type check or the tests fail on it (D-119).
8. **Check on real data.** For anything user-visible, the coordinator tells Kirill what to look at in
   the deployed app, in Russian, in two or three sentences.

## Taking the next task

Each task runs in a fresh session, so stale context from earlier tasks costs nothing. Follow-ups on the
same PR stay in its session. When Kirill asks for "the next task" without naming one, act as the
coordinator:

1. **Triage first.** Give every open issue that has no type label one, give every `bug` without a
   priority its `P` label (a Bug form's Priority answer), and rewrite Russian issues in English. Where
   Kirill answered a `needs-decision` issue in a comment, record the answer as described in Talking
   to Kirill.
2. **Take the first that exists**, skipping issues that are assigned or have an open PR, and assign the
   one you take:
   - an issue labeled `bug` with `P0` or `P1`, highest priority first;
   - an open Dependabot PR: reviewer and security-auditor (D-08), then merge or close it;
   - the first issue in the current phase's order in docs/ROADMAP.md whose dependencies are closed and that is
     not labeled `needs-decision` or `P3`, when the phase has one;
   - else the oldest other open issue not labeled `needs-decision` or `P3`.
3. **Nothing left:** check the current phase's gate in docs/ROADMAP.md. If it passed, file the next
   phase's issues; otherwise tell Kirill what it is waiting for.

Say in one line which task you took and why. When its PR is merged, tell Kirill what to check, if
anything, which task comes next, and which `needs-decision` questions are still waiting for him.

In cloud sessions `gh issue` and `gh pr` fail because they use GraphQL; use REST through `gh api`,
for example `gh api 'repos/kshilimanov-design/tripsheet/issues?state=open'`.

## Bug gate

- While any open issue has `bug` together with `P0` or `P1`, nobody starts feature work; the coordinator
  assigns the bugs first.
- CI enforces it: the Feature gate check fails on PRs labeled `feature` while such bugs are open.
- The check runs on PR events only. Before merging a feature PR, re-run the check if a P0/P1 bug was
  filed after it last ran.

## Recurring work

| What | When | Who | Output |
| --- | --- | --- | --- |
| Security audit | Weekly | security-auditor, as a scheduled cloud task | Issues labeled `security` |
| Sanity sweep | Weekly | reviewer | Issues for drift, dead code, growing complexity |
| Dependency updates | Weekly | Dependabot, then reviewer and security-auditor (D-08) | PRs labeled `chore` |

## Talking to Kirill

- In the chat: Russian, short, decision first. Options with a recommendation when a choice is needed.
- On GitHub: English only (CLAUDE.md rule 9). A question for Kirill goes in the issue in English and to
  him in Russian in the chat.
- Kirill answers in his own words, usually in the chat with any session, sometimes in an issue comment.
  Whoever gets the answer records it in the issue in English, keeping his meaning, and removes
  `needs-decision`; if the answer does not clearly settle the question, ask him back and keep the label.
  The issue's own PR updates docs/DECISIONS.md. Sessions start fresh, so an answer kept only in a chat
  is lost.
- Never paste real data into issues or PRs: they are public. Refer to "Tuesday's second dash" rather
  than addresses or coordinates.
- He works from a phone: link the exact PR, issue or app screen.

## Data for testing

- Unit tests: synthetic fixtures in tests/fixtures/synthetic/.
- Golden datasets (real days with checked answers and v1 outputs): private repository `tripsheet-fixtures`
  (D-11); format in docs/design/0002-golden-datasets.md. The comparison is built in phase 2; until then,
  rely on unit tests and RULES.md.

## Usage limits

The Claude plan's limits are shared by all threads. Prefer Sonnet for implementation and Haiku for
lookups; keep Opus for design, review and security. When limits get tight, run one thread at a time.
