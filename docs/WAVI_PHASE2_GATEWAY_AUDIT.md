# Phase 1 — audit and reconciliation

**Date:** 2026-11-28. **Branch:** `integration/local-execution-gateway`, cut from
`feature/ableton-daw-companion` @ `ca6dbabb`.

Phase 1 only. Phases 2–5 are scoped at the end with their blockers stated.

## 1. Integration base

| Branch | Head | State |
|---|---|---|
| `feature/ableton-daw-companion` | `ca6dbabb` | **221 commits ahead** of `origin/main`; contains `origin/main` as an ancestor |
| `origin/main` | `567e6abc` | the base Jack worked from |
| Jack's three PRs | `feature/amxos-yamaha-poc` | all based on **`main`** |

**Base chosen: `feature/ableton-daw-companion`.** It is a strict superset of
`main` and carries Project Brain, the DAW adapters, the bridge hardening and
the runtime-validation work. Jack's branches are based on a `main` whose
`main.ts` differs structurally — his diff context shows `const store = new
Store()` at module scope and `app.whenReady()` around line 118, where the
integration branch initialises the store *inside* `whenReady` several hundred
lines lower. A merge of the PRs as they stand would conflict across the whole
startup sequence and could silently revert hardening.

**Therefore: port selectively, do not merge the PRs.**

## 2. What actually works — verified at runtime, 2026-11-02

Verified by executing a development-signed build, not by reading code:

| Capability | Status | Evidence |
|---|---|---|
| App launches, window appears | **WORKS** | window count 1, renderer helper, bundle intact |
| SQLite init | **WORKS** | "Database initialized in 13ms" |
| Project discovery | **WORKS** | fixture indexed as "Sunshine", DAW "Ableton Live" |
| File indexing + change detection | **WORKS** | files 4 → 5 on a new `.wav` |
| Project Brain memory | **WORKS** | `file-count` 0 → 5 from a watcher event; facts 16 → 22 |
| Assistant read-only search | **WORKS** | `q=vocal` → `vocal.wav` |
| Bridge auth / Host / Origin / CORS | **WORKS** | 401/403/405 as designed, live |
| Persistence across relaunch | **WORKS** | 641 projects survived restart |

**Known broken, unfixed:**

- `safeStorage.decryptString()` hangs startup **indefinitely** when a stored
  token was encrypted under a different code signature. No window, no timeout.
- The v1.1.0 release candidates in `release/` carry the
  `node_modules/node_modules/` packaging defect and never open a window.

**Never executed:** authenticated staging smoke, any cloud round-trip, any
native DAW control.

## 3. The port 47821 conflict — three parties, one port, one token

| Party | Role | Port | Token |
|---|---|---|---|
| Wavi Studio bridge | **server** | binds 47821 | **writes** `~/.wavi/bridge-token` as a **UUID** |
| WaviAgent (Swift) | **client** | calls 47821 | **reads** that file |
| AMXOS connector (PR) | client of a *daemon* | assumes 47821 **is the daemon** | **writes** that file as **48 hex chars** |

Both halves of the third row are collisions with shipping behaviour:

- **Port.** The daemon cannot bind 47821 while Studio is running, and the
  connector's `POST /amx/v1/verbal-revision` would reach Studio's bridge, which
  has no such route.
- **Token.** The formats are mutually exclusive. Studio's bridge requires a
  UUID; a 48-character hex token is rejected and replaced. Whichever process
  writes last breaks the other. A shared secret with two owners and two formats
  is a race, not a secret.

### Reconciliation (implemented)

`electron/amxosEndpoint.ts` + 12 tests:

- Studio keeps **47821** and `~/.wavi/bridge-token`. It is the incumbent and
  WaviAgent hardcodes both; moving Studio breaks a shipped client.
- AMXOS gets **47822** and `~/.wavi/amxos-token`.
- Pointing the connector at 47821 is **refused by name**, with the correct port
  in the message — it is not a preference that fails later, it would send
  render commands and a daemon credential to the process holding the user's
  library.
- The connector may **not** write Studio's token file.
- The daemon must be loopback: it renders from local paths, so a remote one
  could not read them and sending those paths off-box leaks the filesystem.
- Resolution distinguishes *not configured* from *misconfigured*; the original
  returned `null` for both.

## 4. `/run-command` — a correction I owe

When I removed `POST /run-command` as an RCE I reported **"zero consumers."**
That was true of the `wavio-studio` repository, which is what I searched, and
**wrong across the product**.

`WaviAgent/WaviStudioBridge.swift` calls it, and
`WaviAgent/WaviToolParser.swift:169` reaches it from a **model tool call**:

```swift
case "run_command":
    if let cmd = call.params["command"] as? String {
        let result = try await bridge.runCommand(cmd, cwd: cwd)
```

`call.params["command"]` is authored by the LLM. The live chain was:

> Claude → `run_command` → `POST /run-command` → `/bin/sh -c` on the user's Mac

That is exactly the "no model-authored subprocess commands" this phase
forbids, and it was shipping. **Removing the route was right**, and more
urgent than I understood at the time. It does break WaviAgent's `run_command`
tool, which must be replaced by typed operations rather than restored.

## 5. Proposed command protocol — for Codex to agree or amend

The gateway's contract, offered as a starting point. Nothing here is built yet.

```jsonc
// Cloud → workstation. Retrieved by the workstation; never pushed to it.
{
  "commandId": "cmd_…",            // idempotency key; one execution per id
  "issuedAt": "2026-11-28T…Z",
  "expiresAt": "2026-11-28T…Z",    // the workstation refuses stale commands
  "workstationId": "ws_…",
  "verb": "daw.transport.play",    // from a FIXED vocabulary, never free text
  "arguments": { },                // schema-validated per verb
  "requiresApproval": true         // advisory; the workstation decides
}
```

Non-negotiables, each a lesson from something already found in this codebase:

1. **A closed verb vocabulary.** No `command` string, no shell, no executable
   path. A verb the workstation does not implement is refused, not forwarded.
2. **The workstation is authoritative.** `requiresApproval` from the cloud can
   only *add* friction. Whether a verb needs confirmation is decided locally
   from a local allowlist — the existing `ACTION_ALLOWLIST` already works this
   way and a model emitting `requiresConfirmation: false` has no effect.
3. **Retrieval, not push.** The workstation polls; the cloud cannot open a
   connection into the machine.
4. **Idempotent by `commandId`**, single-use, so a retry cannot double-execute.
5. **Results report what happened**, from the executing tool, never the
   requester's prediction.

Verbs proposed for Phase 3, deliberately small:
`session.read`, `transport.play`, `transport.stop`, `transport.loop`,
`track.volume.set`, `session.state.read`.

## 6. Phases 2–5 — scope and blockers

**Phase 2, gateway.** Buildable now on the reconciled base. The hard part is
not the HTTP; it is that registration, approval and execution must reuse the
existing confirmation and allowlist machinery rather than growing a second one.

**Phase 3, native Ableton.** The only documented control surface is the Live
Object Model via a Max for Live device or a MIDI Remote Script. Neither exists
in this repo today — `electron/ableton.ts` is a *folder scanner*, not a control
interface. Real transport and volume control requires shipping an M4L device or
remote script and a socket between it and the gateway. That is the honest
scope; nothing currently in the tree does it.

**Phase 4, AMXOS.** The daemon is Jack's proprietary component and is **not
available here** — `AMXOS_DAEMON_TOKEN` is unset and nothing listens on either
port. A labelled test provider can be built against the documented request
shapes seen in the PR (`/amx/v1/verbal-revision`, job polling, WAV output). No
proprietary algorithm would be copied or reimplemented.

**Phase 5, demonstration.** Depends on 2–4. A genuine mobile→workstation demo
also needs the cloud queue, which is Codex's side.

## 7. Not done, and not claimed

No code from Jack's PRs has been merged or ported yet — this phase decided
*where* it can safely land and fixed the collision that blocked it. No gateway,
no Ableton control, no AMXOS provider, no demonstration. Nothing was deployed
and no credential was touched.
