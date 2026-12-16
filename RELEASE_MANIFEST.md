# Yamaha release candidate — integration baseline

These are the exact component commits checked on the macOS VM. The Studio
pin is the integration commit immediately before this documentation; use
the pinned commits for reproducible builds. The shared integration branch
is `yamaha-rc` in all four repositories. Follow-up PRs target that branch,
not `main`. This is not a production deployment or an end-to-end sign-off.

| Repository | Branch | Commit SHA | Merged PR heads, in order |
| --- | --- | --- | --- |
| RGDeva/wavio | `yamaha-rc` | `fec0c76eeca1ee97b3b2fae3138a74538108d033` | #8, #10, #9 |
| RGDeva/wavio-studio | `yamaha-rc` | `6c601cb33c0577aed786dba7878d6695776adae9` | #2, #3, #8, #5, #6, #7, #4 (base: `feature/ableton-daw-companion`) |
| RGDeva/wavi-agent | `yamaha-rc` | `bc78437736da0aedb5b5806909b8cea6a6ada01b` | #2, #3 |
| RGDeva/wavi-worker | `yamaha-rc` | `53c3e8d6422c96612b20041061da983ce221e3b2` | #1 |

## Environment, commands, and results

Run commands from each pinned checkout. Web and Studio were checked with
Node 22.24.0. Node 22 is required by Studio, including its isolated SQLite
test install. See the [Mac runbook](scripts/mac-rc/README.md) for macOS
26.6.2 arm64, Live 12 Trial 12.4.17, BlackHole 2ch and the preserved Glass
Harbor rehearsal. The installed Ableton script matches the Studio pin
(SHA-256 `b36ecca0ea526b6f65486207dea476daad96955eebd860f73e24c7c9cd7e6cda`).

| Repository | Build | Checks and observed results |
| --- | --- | --- |
| wavio | `npm ci && npm run build` | Vite: `✓ built in 18.49s`; `npm test`: 76 files, 507 tests passed; `npx tsc -p tsconfig.app.json --noEmit`: exit 0. `npm run lint`: 494 errors, 54 warnings (matches PR #9's recorded baseline). Installation reported 92 dependency advisories. |
| wavio-studio | `npm ci && npm run build` | Vite: `✓ built in 3.07s`; Electron TypeScript: exit 0. `npm run test:setup-native && npm test`: 96 files, 1,750 tests passed, including 10 icon-asset tests. `python3.12 native/ableton/test_note_seek.py`: 2 stub tests passed. |
| wavi-agent | `open WaviAgent.xcodeproj`, select the WaviAgent scheme and My Mac, then Product → Build | Xcode 26.6 Debug, ad-hoc local signing: `Build succeeded`. `swift scripts/validate-tool-parser.swift`: 34 passed, 0 failed. XCTest and the local speech/model eval were not verified. Do not use terminal `xcodebuild` on this VM; see the Agent runbook for preserving TCC permissions. |
| wavi-worker | `npm install --no-package-lock && npx wrangler deploy --dry-run` | Wrangler dry run: 4.42 KiB upload size, no deployment. `npm run typecheck && npm test`: 5 passed, 0 failed. Live proxy calls were not made. |

### Runtime configuration for isolated QA

- **Web/API:** Isolated Supabase/Postgres and object storage with test-only
  credentials, an isolated Privy app for separate owner and reviewer
  identities, and a full-stack web/API runtime. Use the repository's
  `npm run dev:full` runbook, which requires test Stripe configuration; plain
  `npm run dev` serves Vite only. No isolated backend or test identities were
  verified on this VM. Docker is unavailable here; use a native local stack
  or an authorized disposable hosted environment.
- **Studio:** Use a separate `WAVI_USER_DATA_DIR` in an unpackaged dev
  launch, and explicitly set both `WAVI_API_BASE_URL` (including `/api`)
  and `WAVI_PUBLIC_URL` to the isolated environment. Unset overrides
  default to production. Do not use `WAVI_E2E` or the existing QA panel
  as evidence for the real workflow.
- **Ableton:** Authorize the vendor trial normally, install and select
  `WaviNoteSeek`, and open the saved Glass Harbor Set. Studio and the
  Remote Script communicate over authenticated loopback on port 47822;
  the Agent uses the Studio bridge on port 47821. Verify the audio engine,
  meters, and BlackHole capture independently of transport.
- **Agent/Worker:** Typed local commands need Studio running and signed
  in. For voice, install the pinned Whisper/model per the Agent README
  and grant microphone access; optional local paraphrase parsing also
  needs the pinned llama.cpp CLI/model. For cloud paths, configure
  `WAVI_WORKER_URL` and authorized test-only provider credentials in the
  Worker environment. Do not point a rehearsal at production.

### Database migrations

Use the pinned web repo's baseline schema and migration history on a
disposable environment. Relative to the web integration's main base,
apply the following additions in order; none were applied in this handoff:

1. `supabase/migrations/20261215060000_scope_storage_reservations_to_owner.sql`
2. `supabase/migrations/20261215061000_write_desktop_project_revision.sql`
3. `supabase/migrations/20261216090000_project_review_rooms.sql`

## Included capabilities and remaining gates

- **Web:** Owner-scoped Studio uploads and published revision identity,
  version-pinned review/preview and pack media, private review links,
  comments and presence, Vault A/B comparison.
- **Studio:** Reappearing and renamed mix reconciliation (PR #5,
  including `1111186`, `aa607db`, and `8ed321a`), restored legacy
  profile ownership (`b771c5d`), literal path matching (#7), and pinned
  DAW project checksums (#6, `9047468`). Publishing a DAW pack requires
  a synced project file and checksum; audio-only packs still omit it.
  The Ableton adapter authenticates on loopback, verifies active
  Arrangement playback after settling, and can fall back to the
  versioned Wavi player.
- **Agent/Worker:** Typed Studio actions and local Whisper routing;
  request validation and streaming/content-type handling in the proxy.
- **Contract gap:** The real desktop review-notes response omits
  `createdAt` and `publishedAt`. With multiple notes by one author,
  Studio cannot pick the latest without comment timestamps; without
  either timestamp it also cannot show the saved-Set warning. The
  warning cannot detect unsaved Live edits even after the API gap is fixed.
- **Not accepted yet:** Live trial entitlement, end-to-end Studio
  ingestion and authenticated publishing/review, notification delivery,
  real Agent-to-Live seek and player fallback on these commits, browser
  and desktop visuals, and audible capture. The preserved earlier
  recording is baseline evidence only. No production systems were
  migrated or deployed.
