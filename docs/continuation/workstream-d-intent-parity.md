# Workstream D: Studio intent parity with the shared corpus

Branch `feature/intent-corpus`, stacked on `feature/session-workflows` (PR #30).

`src/lib/agentIntent.ts` now matches Wavi Agent on the shared corpus in `wavi-agent/eval/intent-corpus.json`:
- `removeSpokenFillers` strips spoken lead-ins and tails before matching.
- `containsSelfCorrection` turns "do X, actually never mind" into a clarification. Nothing runs.
- "What did Maya and Jordan change?" asks for one collaborator at a time.
- Cross-DAW blockers accept "this" without "project" and "why can't I open this in REAPER".
- "Make a private review link for this version" and "Show me how this link performed" route as they already do in the Agent.

Also on PR #30 (`aafa121`): workflow run ids use Web Crypto because `studioActions` pulls the workflow module into the renderer bundle, where `node:crypto` broke the Vercel build.

Tests: `src/lib/agentIntent.test.ts` 62/62. Shared eval: corpus routed 57/57 with 0 unintended executions on both matchers.

No contract change. No native dependency.
