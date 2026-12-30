# Tripsheet — agent instructions

## What this is

A static web app that builds an IRS mileage log for a gig driver from Google Maps Timeline,
DoorDash exports and dashcam GPS, with Amazon Flex trips marked by the user. All processing and
storage happen in the user's browser; the site is served from GitHub Pages.

This is a **tax document tool**. Accuracy and auditability beat speed and cleverness. Never silently
guess anything that changes a deduction: attach confidence and evidence, and send doubtful cases to
the review queue.

Tripsheet is version 2 of `kshilimanov-design/gtldd-parse` (v1, Python/Flask), rewritten from scratch.
v1 is a read-only reference:
its `CLAUDE.md` is the most detailed domain description and its tests hold many real edge cases.
Do not port v1's repair stages; docs/spec/LEGACY_MAP.md says what replaces each of them.

The owner, Kirill, does not read code. He works from his phone: he files tasks, answers
`needs-decision` questions and checks results on his own data in the browser.

## Read before working

- docs/ARCHITECTURE.md — layers, storage, external services and their usage policies, security
- docs/DECISIONS.md — decisions already agreed with Kirill (do not reopen them silently)
- docs/WORKFLOW.md — roles, labels, the bug gate, how a task flows to a merged PR
- docs/ROADMAP.md — phases, gates, current status
- docs/spec/RULES.md — every processing rule with a stable ID; docs/spec/SOURCES.md — input formats

## Commands

```
npm ci              # install exactly what package-lock.json says
npm run dev         # local dev server
npm run typecheck   # tsc, no emit
npm test            # vitest, once
npm run build       # production build into dist/
npm run check       # typecheck + test + build; run before every push
npm run test:browser   # the main flow in Chromium, on the build in dist/ (CI runs it too)
npm run compare -- <tripsheet-fixtures>   # what the change does to the full real dataset; miles stay out of GitHub
```

In cloud sessions `gh issue` and `gh pr` fail (they use GraphQL); use REST through `gh api`.

## Hard rules

1. **No real data in this repository.** It is public. Never commit Timeline exports, DoorDash CSVs,
   dashcam files, databases, screenshots of real days, or anything derived from them, even
   "anonymized" (tracks can be re-identified by matching them to the road map). Unit tests use tiny
   synthetic fixtures in tests/fixtures/synthetic/. Golden datasets live in the private fixtures
   repository (D-11). CI runs scripts/check-no-real-data.sh. Issues and PRs are public too.
2. **src/core is pure TypeScript**: no DOM, no network, no storage, no clock or randomness inside
   logic. It must run unchanged in a Web Worker and in Node tests.
3. **Every processing rule has an ID** (for example `EVT-01`) in docs/spec/RULES.md. Code that
   implements a rule names the ID in a comment. A PR that changes behavior updates RULES.md.
4. **The timeline is an alternating sequence stop → trip → stop** without gaps or overlaps. Build it
   correctly once and test the invariant; do not add passes that repair it afterwards.
5. **Inferences carry confidence and evidence** (the rule IDs that fired). Low confidence goes to the
   review queue.
6. **External services only through the shared client** with its rate limiter and cache, within each
   service's usage policy (docs/ARCHITECTURE.md, External services). Add new hosts to the CSP in
   vite.config.ts in the same PR.
7. **Untrusted text stays text**: place names, geocoder answers, file contents and model output are
   never rendered as HTML (no `innerHTML`, no `dangerouslySetInnerHTML`). The in-app AI can only
   propose changes; the user accepts them.
8. **Kirill decides what the product does.** If a task would change user-visible behavior or contradict
   docs/DECISIONS.md, label the issue `needs-decision`, write the question in the issue with the
   options and your recommendation, and ask Kirill the same question in Russian in your chat with
   him. Never guess the answer, but do not sit idle either: finish only what stays correct whichever
   option he picks, and give the rest no default (where code must handle the case, send it to the
   review queue with the question as the note). Write in the issue what is left, link your PR with
   `Refs #N` instead of `Closes #N`, and keep the label.
9. **English only on GitHub.** Files, commit messages, branch names, issues, pull requests, comments
   and labels are in English; Russian appears only in chat replies to Kirill. When Kirill writes an
   issue or a comment in Russian, rewrite it in English when you pick it up, keeping his meaning.
   CI rejects Cyrillic in tracked files and in pull request titles and descriptions
   (scripts/check-english.sh).

## Workflow in short

- Work comes from GitHub issues. Bugs carry `bug` plus `P0` to `P3`; features carry `feature`. P0 and P1
  need a case from real data or ordinary use (docs/WORKFLOW.md, Labels).
- One issue per session: Kirill starts a fresh session for each task. Asked for "the next task", pick
  it as docs/WORKFLOW.md (Taking the next task) says.
- **Bug gate**: while any open P0/P1 bug exists, do not start feature work. CI enforces it for PRs.
- Non-trivial task: the `architect` subagent writes docs/design/NNNN-title.md before any code.
- One task, one branch, one PR. Small commits, Conventional Commits (`feat:`, `fix:`, `docs:`,
  `test:`, `refactor:`, `chore:`), messages say why.
- Before opening a PR: `npm run check`, then the `reviewer` subagent on the diff. Fix what it finds.
- Required to merge: CI and Feature gate green. Then auto-merge.

Details: docs/WORKFLOW.md.

## Engineering discipline (kept from v1)

- Finish the task with the minimum sufficient approach. Planning can lean strong; execution stays light.
- Before starting, restate: what the user wants, scope, what is out of scope, definition of done.
  Write a minimal plan: goal, non-goals, acceptance criteria, what stays untouched.
- Read the code directly instead of guessing. Fix root causes; no compatibility layers, parallel
  implementations or copies kept "just in case".
- Do not design for imagined future use. Stop and shrink the plan when you notice new abstractions,
  config layers or many unrelated files.
- Tests serve the acceptance criteria of the current change: usually one main path and one critical
  failure path. Exception: anything that affects miles, classification or totals gets regression
  tests, and golden datasets are the final judge.
- Changed from v1: several agents may work in parallel on different tasks, but each task is still
  done end to end by one thread.

## Roles and models

| Subagent | Model | Use for |
| --- | --- | --- |
| architect | opus | design notes, rule changes, data model, ambiguous requirements |
| implementer | sonnet | writing code and tests for a settled task |
| reviewer | opus | reviewing every diff before merge; weekly sanity sweep |
| security-auditor | opus | weekly audit; PRs touching rendering, storage, network, AI or dependencies |
| scout | haiku | finding code, running tests and summarizing failures, doc chores |

Use the cheapest role that can do the job; do not run maximum effort by default.
