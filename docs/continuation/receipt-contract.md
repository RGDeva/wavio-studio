# Slice 22: agent receipt contract (Studio and wavi-agent)

The companion's decoder broke for every named command once (audit F1) and nothing noticed, because nothing checked
Studio's real receipts against `WaviStudioBridge`. This slice adds a contract both repos test against.

## What it is

- `scripts/agent-receipts.mts` runs Studio's real action entry (`createStudioActionExecutor` over
  `createAgentCommandExecutor`, the path `POST /v1/actions` takes) against a throwaway fixture and writes
  `docs/contracts/agent-receipts.json`: 91 answers covering all 30 command tools the companion can call, in the shapes
  they really come back in (verified, preview, confirmed, expired or reused approval, wrong-project approval, ambiguous,
  not found, unavailable, unsupported, denied, signed out), with Maya (a verified collaborator) and Bob (a name nobody
  has notes under) for the people tools. It also records `studioCapabilities()` for the fixture's two projects.
- The fixture: a temp folder with a "Glass Harbor" project (the mini Ableton set from
  `electron/projectManifest/fixtures`, gzipped as a real `.als`), 16-bit WAVs generated in code (two mix versions,
  four stems, three takes, a reference, two kick samples), in-memory index rows, Maya's open note at 0:12 on published
  v4, Studio's publish record for v4, a fixed clock (Dec 25, 2026, 3:00 PM) in UTC, and an "Empty Room" project with
  nothing indexed. No network, no database, no Electron.
- Real code: the executor and argument checks, approvals, every receipt's wording, Mix Check's analyser on the WAVs,
  the manifest and recipe readers on the set, the Room lookup (against a fake Room API, with its real checksum checks),
  note follow-up, send checks and the send package writer.
- Stubbed, and marked with `stubbedDependency` on each receipt that used one: Project Links (`links`), the FL Studio
  handoff builder (`package`), Ableton's open-set check (`openAbleton`) and the recent-projects query
  (`recentProjects`). Their real implementations need the Wavi API, the database or a running DAW. The wording around
  them is still Studio's.
- Normalized: the temp folder becomes `/WAVI_FIXTURE`, approval tokens become `approval-token-N`, keys are sorted.
  The only 64-character hex strings are checksums of fixture files, and the only UUID is the fixture's Room event id.

## Regenerate

```sh
npx tsx scripts/agent-receipts.mts           # write docs/contracts/agent-receipts.json
npx tsx scripts/agent-receipts.mts --check   # exit 1 if it is stale
```

No npm script: package.json has no pattern for tsx tools, and tsx is not a dependency (npx fetches it). The output is
the same on any machine and time zone; it takes about 10 seconds.

## When it fails

`electron/agentReceiptsContract.test.ts` (vitest, forks pool so it can pin TZ) fails when:

(The forks pin is `poolMatchGlobs: [['**/electron/agentReceiptsContract.test.ts', 'forks']]`. Vitest matches the glob
against the absolute file path, so the first version, a bare relative path, never matched: the test ran in a worker
thread, could not pin TZ, and failed outside UTC. With the `**/` it passes in any zone; checked with
`TZ=Asia/Kolkata npx vitest run electron/agentReceiptsContract.test.ts`.)

1. **The file is stale.** A receipt's wording, fields or status changed. The error shows the first differing lines.
   If the change is intended, regenerate, commit the file, then copy it to wavi-agent
   (`WaviAgentTests/Fixtures/studio-agent-receipts.json`) and run `StudioReceiptContractTests` there before merging.
   If the companion can't read the new shape, fix the companion in the same release.
2. **A command tool is not covered.** A new tool in `agentCommandSchemas` needs cases in the generator, or an entry
   in the test's list of tools the companion never calls as a command.
3. **A path, token or foreign checksum leaked.** A receipt now carries something machine-specific that the generator
   does not normalize. Fix the receipt, not the check.
4. **A status is not advertised.** The executor answered with a status the tool's `resultStatuses` does not list. The
   companion refuses those (`postAgentCommand` checks the list), so add the status to `agentToolEntry` or stop
   returning it.

On the wavi-agent side, `node eval/check-receipt-contract.mjs <studio checkout>` fails when its copy has drifted from
a Studio checkout and names the receipts that moved.

## What the contract found

- wavi-agent could not decode Studio's capability document at all: `WaviStudioCapabilities.ArgumentSchema` accepted
  only the `\S` string pattern, and Studio advertises `^[1-9][0-9]?$` (find_samples and recent_insights `limit`) and
  `^[0-9]{1,3}$` (send_readiness and prepare_send_package `version`). Every command failed before it was sent. Fixed in
  wavi-agent: other patterns are matched as Studio matches them (an unanchored search).
- wavi-agent refused every verified check_mix, compare_mix_to_reference, check_delivery and compare_mix_versions
  receipt, because they carry the measured render's `filePath` and the companion allowed a path only for Room WAVs and
  send packages. Fixed in wavi-agent: an absolute path is accepted for those four tools and never offered for Reveal.
- Latent, not changed: `list_recent_projects` and `find_room_contribution` answer `unsupported` when their dependency is
  missing, but do not advertise `unsupported`. main.ts always wires both, so the shipped app never sends it, and the
  contract leaves those two cases out. If either dependency can ever be absent, add `unsupported` to their
  `resultStatuses` (and the capability snapshot in ACTIONS_CONTRACT.md).

## Not covered

- `navigate_to_comment` and `play_section` answer with review notes and players, which wavi-agent decodes with
  `WaviReviewActionResult` and `WaviLatestMixResult`; their handlers live in main.ts and reviewNotes. A later slice
  could add them with a fixture notes source.
- The phone's remote variants (`context.remote`), which the companion never requests.
- The real Project Links, FL handoff, Ableton and SQLite paths (see Stubbed above).

## Tests

- `npx vitest run electron/agentReceiptsContract.test.ts`: 4 tests.
- wavi-agent: `StudioReceiptContractTests` (5) and `StudioReceiptContractBridgeTests` (1), the latter posting every
  receipt for a listed project through `WaviStudioBridge` against a stub Studio serving the contract's capabilities.
