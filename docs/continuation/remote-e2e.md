# Studio Remote end to end (feature/remote-e2e)

## What shipped

- `e2e/remote.e2e.cjs`: launches the real app signed in against the loopback mock, pairs from
  Settings, Remote, Generate Pairing Code, then acts as the phone: claims the pairing with
  `assistant:read`, queues `agent_command`s, clicks "Check pending commands" and reads each
  command back. 28 assertions; exits 1 on any failure.
- `e2e/lib.cjs`: fixture HOME, signed-in launch, folder add and the v2/v3 bounce drop, shared
  with `e2e/assistant.e2e.cjs` (refactored onto it, behaviour unchanged, still passes).
- `e2e/mock-api.cjs`: in memory, `127.0.0.1` only.
  - `POST /api/remote`: `create-pairing`, `list-sessions`, `revoke-session`, `list-reference-takes`,
    `poll-commands`, `ack-command` with the bodies `electron/remoteReceiver.ts` sends. `running`
    acks claim only a queued command. `poll-commands` does not filter revoked sessions on purpose,
    so Studio's own re-check is what is proven.
  - `POST /desktop/index` `daw-sync`: returns a stable cloud project id per local project, as
    `syncAgent.syncCloudVersion` reads it, so `cloud_id` gets set.
  - `POST /__e2e/phone`: `claim-pairing`, `list-projects`, `queue-command`, `get-command`. Test-only
    path; the real phone endpoints are in the web repo and are not modelled here. It does not
    check scopes before queueing.

## Bug fixed in Studio

Receipts sent absolute local paths to the cloud. Root cause: `executeCommand` acked the
executor's receipt as is, and Mix Check, Compare, Sample Scout and the session report put full
paths (`/Users/<account>/Music/...`) in `evidence` and `summary`, so the OS account name and
folder layout landed in the backend record. Sync already sends basenames for this reason.
Fix: `redactHomePaths` in `electron/remoteReceiver.ts` replaces the home folder with `~` (whole
path segment only) in every receipt string before `ack-command`; the local Activity log keeps
the full receipt. Unit tests in `electron/remoteReceiver.test.ts`; contract note in
`docs/REMOTE_AGENT_CONTRACT.md`. Paths outside home (external drives) are still sent as they are.
The read-only allowlist is unchanged.

## Commands and results

```sh
npm run build:electron
(nohup npx vite --port 5173 --strictPort > vite.log 2>&1 &)   # from this worktree; nothing else on 5173
(cd e2e && nohup node mock-api.cjs > mock.log 2>&1 &)          # restart before each remote run
xvfb-run -a node e2e/remote.e2e.cjs "$PWD" <out>               # ALL PASSED, exit 0 (28 PASS)
xvfb-run -a node e2e/assistant.e2e.cjs "$PWD" <out2>           # exit 0, 22 commands, notes written on approve
rm -rf .checkpoints; git checkout dist-electron
npx vitest run electron/remoteReceiver.test.ts electron/bridgeSecurity.test.ts   # 119 passed
npx tsc --noEmit -p tsconfig.json && npx tsc --noEmit -p tsconfig.electron.json  # both clean
```

Covered: check_mix (v3, clipping), compare_mix_versions (v2 to v3), review_takes, find_samples,
preview_session_report (42 note lines, no `approval`/`confirmTool`/`token` in the raw JSON, no
file), write_session_report and an approval token in fields (requires_desktop, no `Wavi Notes`
folder), unknown tool, `toString`, `navigate_to_comment` (denied), `create_private_link`
(requires_desktop), unknown and malformed projectId, extra payload key, pairing without
`assistant:read`, pairing revoked after queueing (acked `failed`, no receipt), original pairing
still works, no receipt contains the home path, Activity lists the remote commands.

## Limits

- The phone half is a stand-in; it proves Studio's side, not the web `/remote` page or its endpoint names.
- Refusals acked `failed` (revoked, missing scope) are not written to the Activity log; only completed receipts are.
- The mock's later upload steps answer empty, so the sync item fails and Activity shows
  "Sync failed: Failed to parse URL from undefined". That is the mock, not Studio.

## Real phone plus Mac run

1. Web repo has shipped the `docs/REMOTE_AGENT_CONTRACT.md` checklist (`agent_command`,
   `assistant:read` scope and consent UI, receipt rendering).
2. Mac: signed-in Wavi Studio build with this branch; a project in a watched folder that has
   synced once (so it has a cloud id), with at least two bounces and some takes.
3. Settings, Remote, Generate Pairing Code. On the phone, signed in as the same owner, open
   `/remote`, enter the code within 5 minutes and opt in to assistant access.
4. From the phone run Check mix, Compare versions, Review takes, Find samples, Session report;
   then ask to save the report. Studio picks them up on its own within about 5 s
   (background poll, see docs/continuation/remote-poll.md). Expect receipts on the phone, paths shown as `~/...`, and
   "Open Wavi Studio on your computer" for the save, with no `Wavi Notes` file created.
5. Revoke the pairing on the Mac, queue a command from the phone, check: it must be refused.
