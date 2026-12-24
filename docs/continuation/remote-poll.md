# Studio Remote background poll

Branch `feature/remote-poll`, based on `feature/delivery-integration`. Uncommitted for review.

## What shipped

Studio now picks up phone commands on its own while paired, so a producer can use the
assistant from the phone while away. Before this, a queued command only ran when someone
clicked "Check pending commands" on Settings, Remote.

- `electron/remotePoller.ts` (new): `RemotePoller` decides when to check and reports why it is
  paused. Every check calls `StudioRemoteReceiver.pollAndExecute`, the existing path, so pairing
  re-validation per command, the read-only allowlist, and token and generation checks still apply.
  - Runs only while signed in and `list-sessions` shows an active, unrevoked, unexpired pairing for
    this desktop with `assistant:read`. A pending pairing created here in the last 10 minutes is
    watched until the phone claims it.
  - 5 s while the pairing was active in the last 3 minutes, 30 s when idle, plus or minus 20 percent jitter.
  - Network errors and 5xx back off 10, 20, 40, 80 s, then 120 s (capped, after jitter too).
  - A 401 stops it with "Paused: sign in again" / "Sign in again to use the phone remote".
  - Never overlaps: one check at a time, and the manual button waits for a background check
    instead of racing it (before, a race would have reported "No pending commands").
  - Bound to the token and `plCoordinator.generation` at start; any change stops it. Stops when
    the last assistant pairing is revoked or expires, and for good on quit.
  - `powerMonitor` suspend pauses it (an in-flight result is discarded); resume checks once at once.
- `electron/remoteReceiver.ts`: `RemoteApiError` carries the HTTP status; a non-JSON error body
  (proxy 502 page) no longer throws a parse error; `desktopDeviceId` getter.
- `electron/main.ts`: creates the poller next to the receiver. Starts it after token restore and
  after sign-in; stops it in `clearDesktopSession`; refreshes after create-pairing, revoke and
  the manual check; `quit()` in `before-quit`; suspend and resume hooks. New IPC
  `remote:pollStatus` (in-memory, no network). `remote:pollNow` now goes through `checkNow()`.
- `src/pages/RemotePage.tsx`: status line under the manual button, read once a second:
  "Listening for phone commands (checked 4 s ago)", "... (last check failed, retrying in N s)",
  "Paused: no active pairing", "Paused: sign in again", "Paused: not signed in",
  "Paused: computer is asleep". Buttons on the page get a pointer cursor.
- No new endpoints. Load per paired desktop: 2 requests per 5 s active, 2 per 30 s idle, 0 paused.

## Tests and results

- `npx vitest run electron/remotePoller.test.ts`: 24 passed (fake timers: start and stop
  conditions, pending pairing watch, revoke from desktop and phone, quit, active and idle
  intervals, jitter, no overlap with a slow check, manual check waits, backoff and cap, cap
  with max jitter, 401 on list and on poll, suspend and resume, in-flight discard on suspend,
  generation change, token change, sign-out then sign-in). Registered in `vitest.config.ts`.
- `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.electron.json`: clean.
- Full suite `timeout 1300 npx vitest run`: 123 files, 2482 tests passed.
- `xvfb-run -a node e2e/remote.e2e.cjs "$PWD" <out>`: ALL PASSED (32 checks). Two commands queued
  after pairing with no click completed in about 5 s; the page read "Listening for phone commands
  (checked 0 s ago)"; revoking the last assistant pairing showed "Paused: no active pairing".

## e2e changes

- `e2e/remote.e2e.cjs`: commands are no longer clicked through. The helper waits up to 20 s for the
  background poll. One case still clicks the manual button; it accepts "Checked 1" or "No pending
  commands" because the background poll may win the race honestly. The revoked-after-queue case
  queues with `hold: true` so the poll cannot run it before the revoke, then releases it.
- `e2e/mock-api.cjs`: phone-side `hold` on `queue-command` and a `release-command` action, harness only.

## Limitations

- Polling, not realtime: up to about 5 s latency while active, up to 30 s after 3 quiet minutes.
  The phone's first command after a quiet spell can take up to 30 s unless the backend bumps
  `last_seen_at` when the phone opens `/remote` (asked for in docs/REMOTE_AGENT_CONTRACT.md).
- Pairings that lack `assistant:read` (for example `comments:navigate` only) do not start the
  background poll. Their commands run on the manual check, or on a background check that another
  assistant pairing keeps running.
- On macOS, closing the window leaves Studio in the tray and the poll keeps running, which is the
  point. Quitting stops it.
- A 401 waits for a sign-in or a manual check; it does not retry on its own.

## Native acceptance (Mac tester)

1. Signed-in build of this branch, a synced project with two bounces.
2. Settings, Remote, Generate Pairing Code. The status line reads "Paused: no active pairing" with
   "Waiting for your phone to enter the code".
3. Claim on the phone with assistant access. Within 5 s the line reads "Listening for phone commands".
4. From the phone run Check mix twice without touching the Mac. Both receipts arrive within about 5 s.
5. Close the window (Studio stays in the tray), run Check mix from the phone: it still completes.
6. Sleep the Mac for a minute, wake it, queue a command: it runs right after wake.
7. Revoke the pairing on the Mac: the line reads "Paused: no active pairing" and the mock or
   backend logs show no more `poll-commands`.
8. Sign out: polling stops. Sign back in with a live pairing: it resumes.
