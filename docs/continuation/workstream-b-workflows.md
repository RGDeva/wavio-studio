# Continuation: Workstream B, bounded workflow planner

Branch `feature/session-workflows`, stacked on `feature/project-intelligence` (Workstream A, Studio #29).

## Model
A workflow is a fixed list (at most 6) of existing typed agent commands, in `electron/workflows/workflows.ts`. No free text reaches a step; arguments are the start request's `projectId`, `targetDaw` and `author`, validated by the same schema as single commands.

| Workflow | Steps | Effects |
|---|---|---|
| `session_preparation` | latest version (required), summary, missing dependencies, a collaborator's notes if named | all read-only |
| `review_note_resolution` | that author's notes (required), open their note in the player, mark resolved (reported unavailable, not retryable) | all read-only |
| `collaborator_handoff` | missing dependencies (required), cross-DAW blockers, FL package (FL target only), private review link | read, read, local mutation, externally visible |
| `release_preparation` | latest version (required), diff, missing dependencies, summary | all read-only; publishes nothing (Codex owns release composition) |
| `missing_dependency_inspection` | missing dependencies (required), cross-DAW blockers | all read-only |

## Rules the runner enforces
- Read-only-only workflows run at once. Any workflow with a local mutation or externally visible step is returned as `proposed` and runs only after `start`.
- Approval is the executor's own preview. The runner pauses on `preview`, exposes that step's `approvalSummary` and `approvalToken`, and continues only when the client echoes the token. A forged or missing token is denied; the executor still enforces single use, two-minute expiry and session binding.
- `recovery` lists the only accepted decisions. A required step that fails stops the run (`retry`, `cancel`); an optional one is recorded and the run continues. `unsupported` answers are `unavailable` with `retryable: false`.
- One step at a time per run: a decision during a running step is denied (duplicate-dispatch protection).
- Runs bind to session and project, expire after 15 idle minutes, are capped at 8 per process and dropped on session change.

## Studio surface
- `run_workflow` in `/v1/capabilities`; permissions are the union of its steps' permissions. Contract section in `docs/ACTIONS_CONTRACT.md`.
- Composer phrasings: “Prepare this session”, “Work through Maya’s notes” / “her notes”, “Prepare a handoff for FL Studio”, “Hand this off to a REAPER user”, “Is this ready for release?”, “Check the missing dependencies”. Unknown DAW or missing author asks.
- Composer shows each step with its effect (Read-only, Writes on this Mac, Visible to others), status, receipt or reason, and only the offered decisions as buttons. Screenshots: `docs/screenshots/workflow-*.png` (rendered from the real composer and runner with a scripted executor; not a native run).
- Also fixes Workstream A wording: “an Ableton Live / an FL Studio project”.

## Tests
- `electron/workflows/workflows.test.ts` 13 (definitions, proposal, real-executor approval path with forged token, optional/required failures, retry, cancel, busy guard, session/project binding, expiry, boundary validation).
- `agentIntent.test.ts` 57, `bridgeSecurity.test.ts` 40 (snapshot + dispatch cases), `intelligence.test.ts`, `agentCommands.test.ts`.
- Full suite: 1649 pass, 6 fail, 20 files fail to load; same environmental set as before. `tsc` both configs clean.

## Limitations
- Runs live in main-process memory; a restart forgets them (deliberately: approvals are short-lived anyway).
- Steps run sequentially and are not parallelized.
- The review-note workflow cannot resolve notes until the review-note contract exposes resolution.

## Native acceptance (Devin, Mac)
1. Glass Harbor selected. Type “Prepare a handoff for FL Studio”. Expect a proposal with 4 steps and 2 approvals; nothing runs.
2. Start. Expect two verified reads, then the package preview. Approve. Confirm the folder exists with the copied stems.
3. At the link preview, choose “Skip this step”. Confirm no new Project Link appears in Studio.
4. Type “Is this ready for release?”. Expect four read-only receipts and no publish.
5. Start a handoff, then sign out before approving. Signing back in, the old run’s Approve must not work.
