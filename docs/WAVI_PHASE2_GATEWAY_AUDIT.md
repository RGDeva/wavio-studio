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

---

# Phase 2 against protocol 1.0 HTTP binding (2026-11-28)

Implemented against `wavio@333abf75`. Codex owns the cloud; nothing here
duplicates it and the protocol was not changed.

## Verified at runtime

| Check | Result | Evidence |
|---|---|---|
| Keychain startup hang | **FIXED** | undecryptable token seeded; window 1, Keychain touched 5.1s *after* DB init, bad token discarded |
| Cross-application auth (WaviAgent ↔ Studio) | **PASS** | token mode 600; `/health` 200 unauthenticated; `/project-context` 200 with token, **401** without |
| `/run-command` dead on the live server | **PASS** | **410** from the running bridge |
| Proof signatures accepted by the cloud's verifier | **PASS** | every device + registration proof verified with `validWorkstationSignature` from `api/_lib/workstation-proof.ts`, vendored verbatim |
| Deterministic output accepted by the cloud's WAV verifier | **PASS** | sample rate, channels, duration, bytes and SHA-256 agree with `readVerifiedWave` |

## Not verified, and why

- **Authenticated staging acceptance.** Needs a staging Privy token, Preview
  deployment access and the staging Supabase project. No credentials here.
  Local integration against the real service is not feasible for the same
  reason — the API depends on Supabase and Privy, not just an HTTP listener.
- **Desktop sign-in.** Same blocker, and see the diagnosis below. I previously
  wrote that the *mechanism* is exercised, citing "protocol registration logs
  on boot". **That was wrong.** The log line in question is the deep-link URL
  scheme (`authLog('protocol-registered', …)`), which has nothing to do with
  the workstation command protocol. Token storage and lazy Keychain restore
  are exercised; nothing about the workstation protocol was.
- **Native Ableton control.** See below.

## Ableton — native control, verified 2026-11-28

The control surface was enabled in **Ableton Live 12 Suite** and the four
required actions were executed against the running application. This is not a
mock: Live was listening on 127.0.0.1:9877 and reported each result itself.

```
PASS  session.read: tempo=120 playing=false loop=false tracks=4
PASS  track.read: track 0 "1-MIDI" volume=0.8500000238418579 (0.0 dB) identity=issued
PASS  transport.play: is_playing=true
PASS  transport.stop: is_playing=false
PASS  track.volume.set: requested=-6.0dB observed=-6.0 dB (0.6999872326850891)
PASS  volume.stale_identity_refused: code=stale_target
PASS  volume.restored: back to 0.8500000238418579 (0.0 dB)
RESULT: PASS — all steps verified against a running Ableton.
```

The adapter's own code path is covered too, not just the socket sequence:
`electron/providers/abletonLive.real.test.ts` drives the real
`AbletonProvider` against the running Live. It skips itself unless
`WAVI_LIVE_ABLETON=1`, so the gate never depends on a DAW being open.

### The one defect this found: mutations need a target identity

`track.volume.set` failed on the first run. Live answered:

> `identity_required` — "Read the target identity before this operation"

The remote script refuses a mixer write unless the caller has just read the
target and hands back the token Live minted for it, and answers `stale_target`
if that token no longer refers to the same object. The adapter was writing by
track *index* alone, which is only correct until the user reorders or deletes a
track — at which point the same index is a different track and the fader that
moves is the wrong one.

So this was Live enforcing the precondition the contract already places on
adapters: validate the live target before writing to it. The adapter now reads
`get_mixer_state` first and carries the returned `target_id` into the write,
and refuses to write at all if that read yields no token. The test suite
asserts both halves, and the live validator additionally proves a forged token
is **refused** rather than quietly honoured.

Found by executing against Live. Reading the adapter would not have shown it —
the code looked correct, and every mocked test passed.

## Ableton — required GUI step

Everything is staged. `ahujasid/ableton-mcp` (MIT) is installed at
`~/Music/Ableton/User Library/Remote Scripts/AbletonMCP/`, which both Live 12
Suite and Live 12 Beta scan at startup. Only its Remote Script is used; Wavi
speaks the socket protocol directly.

**One step cannot be automated from here** — it is a GUI toggle inside Live:

1. Quit Live if it is open (it loads Remote Scripts at startup).
2. Start **Ableton Live 12 Suite**.
3. **Settings → Link/Tempo/MIDI → Control Surface →** choose **AbletonMCP**.
4. Open any disposable project.
5. `npm run validate:ableton`

The validator reads session state, plays, stops, sets one track's volume and
**restores the original volume**, printing what Live reported at each step. It
changes no project file and saves nothing. With Live closed it prints
`RESULT: NOT RUN` rather than a false pass — which is what it prints today.

Note on that socket: the remote script's listener on 9877 is
**unauthenticated**, by its own source. Wavi treats it as an actuator, never a
trust boundary — approval happens in the gateway before anything reaches the
adapter, and Wavi must never proxy arbitrary commands into it.

## Correction: `run_command` was never shipped in WaviAgent

I previously reported that WaviAgent's model-authored shell chain "was
shipping". That was wrong, and the distinction matters.

`run_command` appears **nowhere in `wavi-agent`'s history** — not at HEAD, and
not in Jack's PR #1, which adds A/B monitor tools and zero `run_command`
lines. It existed only in an uncommitted local working tree.

What *was* committed and shipped is the Studio side: `POST /run-command`
executing `/bin/sh -c`. Removing that was correct and remains so. But the
Swift client that would have called it was never released, so the live
exposure was narrower than I described.

All `run_command` surfaces are now removed from the Swift working tree
(allowlist, dispatch, both prompt vocabularies, and the bridge client method).
Only `WaviToolParser.swift` was committed — its diff against HEAD is purely the
explanatory guard — so the substantial unrelated WIP in `CompanionManager.swift`
and `WaviStudioBridge.swift` stays uncommitted and yours.

Not compiled: that repo's CLAUDE.md forbids `xcodebuild` because it invalidates
TCC permissions.


---

# Phase 2 continued — runtime wiring, staging, sign-in, FL Studio (2026-11-28)

## 1. The gateway had no runtime at all

Every part existed and none of it ran. The only importers of
`electron/gateway/*` were other gateway modules; `main.ts` referenced none of
them. So the client, contract, journal and providers were a complete,
unit-tested engine with nothing turning it over.

Now wired: `orchestrator.ts` (lifecycle), `runtime.ts` (config, credentials,
timers), `install.ts` (Electron construction and IPC), one call in
`main.ts`, five IPC channels, and a Settings panel.

The two protocol rules are enforced in code and asserted by tests that check
**order**, not just outcomes — HTTP calls and DAW calls land in one shared
transcript, so a claim about sequence is a claim about what happened:

```
http:claim → approval:asked → http:approval → http:start
           → daw:transport.play → daw:session.state.read → http:receipt
```

A bug this caught: `busy` was set *after* the claim round-trip, leaving a
window where two overlapping polls both claimed a job.

## 2. Three things the cloud's own code told me, which the prose did not

Read from `RGDeva/wavio@333abf75` (`api/_lib/workstation-api.ts`), not guessed.
Each would have failed invisibly.

| Finding | Why it matters |
|---|---|
| The signed origin is a **Preview `.vercel.app` URL**, not the API base. The server requires HTTPS, no path, `=== WAVI_PUBLIC_URL`, `.vercel.app` | A wrong origin still signs and posts, then returns `bad-proof` as though the key were wrong |
| **Pairing needs a sign-in under five minutes old** (`recentToken`: `iat > now - 300`) | A stored token works for every other call and can *never* pair. The UI must say "sign in again", not offer a button the server always refuses |
| `requesterUserId` is the **Privy DID**, which the workstation must sign | It is the `sub` claim of the bearer token. Reading it locally is not trusting it — it only shapes the signed message, and a wrong value fails the signature |
| `simulated: true` needs `WAVI_WORKSTATION_TEST_EXECUTOR=1` server-side | Otherwise `403 test-registration-disabled` |

My client already matched the device-call binding exactly: UUID nonce per
attempt, 45 s expiry against the 60 s ceiling, identical signed message shape.

## 3. Staging is schema-ready; nothing has paired

Read-only inspection of `wavi-staging` (`qjhzrxgiomctzxdzywhu`,
ACTIVE_HEALTHY):

- `workstation_devices`, `workstation_challenges`, `workstation_proofs`,
  `workstation_jobs`, `workstation_audit` — all present, RLS enabled, **0 rows**.
- `workstation_dispatch(action text, actor text, device uuid, body jsonb)`
  exists and matches the cloud's RPC call exactly. `device uuid` confirms the
  workstationId must be a UUID, which the device identity generates.
- `desktop_tokens` present, 0 rows.

**Remaining blockers are deployment facts, not code:** the Preview origin to
point `WAVI_WORKSTATION_ORIGIN` at, and a fresh Privy sign-in.

### Security advisory, surfaced not acted on

`wavi-staging` reports **7 tables with RLS disabled**: `deal_activities`,
`drive_sync`, `project_events`, `project_links`, `project_members`,
`project_version_files`, `split_signatures`. Anyone with the anon key can read
or modify every row. Not auto-remediated: enabling RLS without policies would
block all access, so the policy design is a decision, not a fix to apply.

## 4. Desktop sign-in — diagnosed

Symptom, from the **installed** v1.1.0 app's log (not a dev build; mine never
launched — see §5):

```
[auth] Token exchange HTTP 500
```

`exchangePrivyJwt()` POSTs `${API_BASE}/desktop/index` with
`X-Desktop-Action: create-desktop-token`. In the cloud handler that path
returns 500 only when the `desktop_tokens` insert fails, or from the outer
catch on any thrown error.

**The production Supabase project `wavi` (`bbjfaqzbbjrlhpzdxnlm`) is
INACTIVE — paused.** Every `supabaseAdmin` call against it fails, which
produces exactly this symptom.

I did not query that project: a request to a paused project risks restoring it,
and restoring production is the owner's decision, not mine. The status from the
project listing is the evidence.

## 5. The dev build could not be launched, and why

Not a defect in the wiring — `tsc` is clean and the suite passes — but the
live boot check I wanted is unavailable:

```
$ spctl -a -vvv node_modules/electron/dist/Electron.app
node_modules/electron/dist/Electron.app: notarization indicates this code has been revoked
```

The dev Electron binary is ad-hoc/linker-signed and Gatekeeper refuses it;
`electron --version` hangs indefinitely. I did not touch Gatekeeper or
quarantine attributes.

Two smaller things found on the way:
- The first `electron/install.js` run exited 0 having extracted only 10 MB —
  `Electron.app` was an empty directory. Removing `dist` first and re-running
  produced a correct 249 MB install. An installer that reports success while
  leaving an unusable tree is worth knowing about.
- `/Applications/Wavi Studio.app` is running and holds the **single-instance
  lock**, so even a working binary exits silently before its first log line.
  `--user-data-dir` sidesteps it without quitting the user's app.

So the gateway is verified by typecheck and 1765 tests, **not** by a live boot.
Stated plainly because the difference matters.

## 6. FL Studio — evaluated, with one contract blocker

`karl-andres/fl-studio-mcp` (MIT, Python, active 2026-11-27, 311 stars).
FL Studio 2024 is installed and `~/Documents/Image-Line/FL Studio/Settings/Hardware`
exists, so native testing is possible — after GUI steps.

**The IPC is not a socket.** It is a file plus a MIDI trigger:

1. write `mcp_command.json`
2. send MIDI Note On, note 127
3. the script executes and writes `mcp_response.json`

That needs a virtual MIDI port (IAC Driver on macOS) and FL configured to
receive it — more setup than Ableton's TCP socket, and the shared command file
has no request ids, so concurrent commands would race. The gateway already
serialises to one command at a time, which is exactly what this requires.

Verb mapping against the contract:

| Contract verb | FL action | Status |
|---|---|---|
| `session.read` / `session.state.read` | `transport.getStatus` (+ `mixer.getCurrentTempo`) | **maps** |
| `transport.play` | `transport.start` | **maps** |
| `transport.stop` | `transport.stop` | **maps** |
| `track.volume.set` | `mixer.setTrackVolume` | **maps with a conversion** — FL takes a normalised 0..1 value and has no dB setter, while the contract specifies absolute `gainDb`. The adapter must own and calibrate that conversion against `getTrackVolume(track, 1)` |
| `transport.loop` | `transport.setLoopMode` | **DOES NOT MAP** |

`transport.setLoopMode` selects **song vs pattern** mode. It is not loop
on/off. The contract's `transport.loop {enabled: boolean}` has no FL
equivalent, so FL cannot honour it as specified and reporting success would be
a lie about what happened.

**This needs Codex, not a unilateral reinterpretation.** Options: let a
provider declare a verb unsupported (the gateway already refuses with
`unsupported` and the registry reports per-provider verbs), or redefine the
verb in a way both DAWs can honour honestly. I have not implemented the FL
provider or installed anything into FL Studio's settings pending that.

Also absent in FL: any equivalent of Ableton's `identity_required` /
`stale_target` interlock, so an FL adapter must do its own read-verify-write
rather than relying on the DAW to refuse a stale target.


---

# Staging acceptance and sign-in diagnosis (2026-11-28)

## Production was never the blocker

Codex's `docs/WAVI_PHASE2_STAGING.md` settles it: the workstation API
**explicitly denies production Supabase and the production Privy app**. The
gateway is staging-only by design, so Wavi production being paused did not
block any of this work. I had been treating the paused project as a gate on the
gateway; it is not.

## Verified against the live staging Preview

`wavi-staging-rgdevas-projects.vercel.app`, 2026-11-28:

| Check | Result |
|---|---|
| `GET /` | **200** — Preview is live, no protection wall |
| `POST /api/workstations` unauthenticated | **401 unauthorized** — first check in Codex's verification order |
| `POST /api/desktop/index` without the action header | **400 X-Desktop-Action header required** |
| `POST /api/desktop/index` create-desktop-token, no bearer | **401 Unauthorized** |
| staging Supabase `qjhzrxgiomctzxdzywhu` | all five `workstation_*` tables + `workstation_dispatch` present |

### The sign-in diagnosis, with a control

Production returns `Token exchange HTTP 500`. Staging runs the same handler
and returns a correct **401**. Same code, healthy on staging, 500 on
production — so the failure is environmental, consistent with the paused
production Supabase project, and not a defect in the handler or in Studio.

Recorded as tests rather than remembered, so the comparison can be re-run.

### A trap worth knowing

`/desktop/index` without the `/api` prefix answers **405**, and every
exchange would fail looking like an auth problem. `electron/config.ts` gets
this right for production (`https://wavi.stream/api`); any staging override
must keep the prefix:

```
WAVI_API_BASE_URL=https://wavi-staging-rgdevas-projects.vercel.app/api
WAVI_WORKSTATION_ORIGIN=https://wavi-staging-rgdevas-projects.vercel.app
WAVI_WORKSTATION_ENABLED=1
```

## What the device-path acceptance proves, and what it does not

`electron/gateway/stagingAcceptance.real.test.ts` drives the real client
against the real deployment with an ephemeral key (skips unless
`WAVI_STAGING_ACCEPT=1`). The server answers:

```
heartbeat from an unregistered device -> 404 workstation-unavailable
claim     from an unregistered device -> 404 workstation-unavailable
```

`workstation-unavailable` rather than `bad-proof` is encouraging but must not
be over-read. The cloud's `deviceAction` validates in this order:

1. proof envelope shape, workstationId and nonce as UUIDs → `bad-proof`
2. `expiresAt` a UTC instant, future, within 60 s → `proof-expired`
3. device lookup → `workstation-unavailable`
4. **signature verification — only after 3 passes**

An unregistered device stops at 3. So this establishes the envelope, the UUID
nonce and the 60-second expiry window, and that an unpaired machine is refused
a job rather than served one. It establishes **nothing** about our Ed25519
signature or RFC 8785 canonicalisation, which are covered offline by signing
against the cloud's own vendored verifier.

## Compatibility with the cloud's gating

The runtime now honours `WAVI_WORKSTATION_ENABLED`, the flag Codex's staging
configuration sets. Absent means "not stated" rather than "off", so existing
configurations are unchanged; an explicit `0` refuses with "disabled" before
mentioning the origin, because a build pointed at a Preview with the feature
switched off would otherwise pair and poll against a deployment that has no
intention of answering.

## Still blocked, and on what

- **Full pairing, claiming and execution against staging.** Needs an owner
  token from the *separate staging Privy app*, issued within five minutes
  (`recentToken`). No automated run can mint one.
- **FL Studio.** `transport.loop` has no FL equivalent. This does not need a
  contract change after all: `ProviderRegistry.resolve` already refuses a verb
  no provider claims, and a provider may declare a subset — so an FL adapter
  can implement the four verbs that map and simply not claim the fifth.
  Installing the remote script into the user's FL Studio settings and enabling
  a virtual MIDI port are GUI steps, as with Ableton.
