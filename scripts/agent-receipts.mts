/**
 * Agent receipt contract generator (slice 22).
 *
 * Runs Studio's real action entry (createStudioActionExecutor over createAgentCommandExecutor, the path the
 * companion reaches through POST /v1/actions) against a throwaway fixture: a temp project folder with small
 * generated WAVs, Ableton's mini set fixture, in-memory index rows, a fixed clock (Dec 25, 2026, 3:00 PM UTC),
 * fixed ids and no network. Every tool the companion can call as a command (WaviAgentCommand.Tool decoded as
 * WaviAgentCommandResult) is run in the shapes it really answers with, and the answers are written, normalized
 * and sorted, to docs/contracts/agent-receipts.json. wavi-agent keeps a copy and decodes every one of them.
 *
 *   npx tsx scripts/agent-receipts.mts           write docs/contracts/agent-receipts.json
 *   npx tsx scripts/agent-receipts.mts --check   exit 1 if the committed file is stale
 *
 * What is real: the action executor, argument checks, approvals, every receipt's wording, Mix Check's analyser
 * on the fixture WAVs, the manifest reader on the fixture set, the recipe reader, the Room lookup and the send
 * package writer. What is a fixture: the index rows (Studio's SQLite rows, kept in memory), the published review
 * notes, the publish records, the Studio window's hint history, and four integrations that need the network, a DAW or
 * the database (Project Links, the FL Studio package builder, Ableton's set check and the recent-projects query).
 * Receipts that went through one of those, or through the window's hint code run here (currentHint, dismissHint), say so in
 * `stubbedDependency`.
 */
// Receipts print local clock times; the contract is written in UTC whatever the machine's zone is.
// This must run before any Date is formatted, and only works where TZ can still change (not a worker thread).
process.env.TZ = 'UTC';

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createAgentCommandExecutor, type AgentCommand } from '../electron/agentCommands.ts';
import { createStudioActionExecutor, studioCapabilities } from '../electron/studioActions.ts';
import { createInsightLog } from '../electron/insights/insightLog.ts';
import { sha256File } from '../electron/insights/sendPackage.ts';
import { analyzeMixFile, probeMixFile } from '../electron/mixCheck/analysis.ts';
import { buildManifestFromDisk } from '../electron/projectManifest/readProject.ts';
import { createRecipeService } from '../electron/pluginRecipes/recipeService.ts';
import { findRoomContribution } from '../electron/roomContributionLookup.ts';
import type { MixFileRow } from '../electron/mixCheck/mixCheck.ts';
import type { LibraryFile } from '../electron/sampleScout/sampleScout.ts';
import { matchAgentIntent } from '../src/lib/agentIntent.ts';
import { answerCompanionHint, answerDismissHint, deriveCompanionHint } from '../src/lib/companionHint.ts';
import { clearHintDismissals, dismissHint as dismissOnDesktop } from '../src/lib/hintDismissalStore.ts';
import { FOLLOWUP_INSIGHT_TYPE, recordEvent } from '../src/lib/proactiveHints.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONTRACT_PATH = path.join(REPO, 'docs', 'contracts', 'agent-receipts.json');
/** Where the fixture's temp folder appears in the contract. Absolute, so path checks still see a path, but nobody's. */
export const FIXTURE_ROOT = '/WAVI_FIXTURE';
/** Ids the fixture itself chose. They look like tokens but are part of the fixture, so the contract may hold them. */
export const FIXTURE_IDS = ['0f6b2c9e-1111-4222-8333-444455556666'];
const ROOM_EVENT_ID = FIXTURE_IDS[0];

const NOW = Date.UTC(2026, 11, 25, 15, 0);
const at = (hour: number, minute: number) => new Date(Date.UTC(2026, 11, 25, hour, minute)).toISOString();
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** Companion-facing outcome of a Studio answer, as the panel reads it. */
type Outcome = 'accepted' | 'approval' | 'clarify' | 'refused';
const outcomeOf = (status: string): Outcome =>
  status === 'verified' ? 'accepted' : status === 'preview' ? 'approval' : status === 'ambiguous' ? 'clarify' : 'refused';

export type ReceiptCase = {
  id: string;
  tool: AgentCommand;
  /** What the companion sends as `arguments` (approval tokens normalized). */
  arguments: Record<string, string>;
  /** True when this answers "Confirm ..." with an approval token from an earlier preview. */
  confirming: boolean;
  outcome: Outcome;
  stubbedDependency?: string;
  result: unknown;
};

export type ReceiptContract = {
  schema: 'wavi.agent-receipts/1';
  generator: string;
  clock: string;
  timeZone: 'UTC';
  fixtureRoot: string;
  fixtureIds: string[];
  /** studioCapabilities() for the fixture's two projects: the tools, argument schemas and result statuses the companion checks. */
  capabilities: unknown;
  receipts: ReceiptCase[];
};

// ── Fixture audio ────────────────────────────────────────────────────────────

/** 16-bit PCM WAV of a sine at `level` (0..1 of full scale). Deterministic bytes. */
function wav(seconds: number, options: { level: number; hz?: number; channels?: 1 | 2; sampleRate?: number; startSilence?: number }): Buffer {
  const sampleRate = options.sampleRate ?? 44100, channels = options.channels ?? 2, hz = options.hz ?? 220;
  const frames = Math.round(seconds * sampleRate), silent = Math.round((options.startSilence ?? 0) * sampleRate);
  const data = Buffer.alloc(frames * channels * 2);
  for (let frame = 0; frame < frames; frame++) {
    const value = frame < silent ? 0 : Math.round(Math.sin((2 * Math.PI * hz * frame) / sampleRate) * options.level * 32767);
    for (let channel = 0; channel < channels; channel++) data.writeInt16LE(value, (frame * channels + channel) * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * channels * 2, 28); header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// ── Normalization ────────────────────────────────────────────────────────────

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as object).sort().map(key => [key, sortKeys((value as Record<string, unknown>)[key])]));
  }
  return value;
}

export type Generated = { contract: ReceiptContract; json: string; fixtureChecksums: string[] };

export async function generateAgentReceipts(): Promise<Generated> {
  if (new Date(NOW).getHours() !== 15) {
    throw new Error('agent-receipts: TZ could not be set to UTC in this process. Run it with tsx, or in a vitest forks pool (see vitest.config.ts poolMatchGlobs).');
  }
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wavi-receipts-')));
  try {
    return await generateIn(base);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

async function generateIn(base: string): Promise<Generated> {
  // Glass Harbor: the pinned demo project. Empty Room: a second project with nothing indexed.
  const home = path.join(base, 'Glass Harbor');
  const empty = path.join(base, 'Empty Room');
  const library = path.join(base, 'Library');
  const write = (file: string, bytes: Buffer | string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); return file; };
  const setXml = fs.readFileSync(path.join(REPO, 'electron', 'projectManifest', 'fixtures', 'glass-harbor-mini.als.xml'), 'utf8');
  const als = write(path.join(home, 'Glass Harbor.als'), gzipSync(Buffer.from(setXml), { level: 9, mtime: 0 } as never));
  write(path.join(empty, 'Empty Room.als'), gzipSync(Buffer.from('<Ableton/>')));
  // The published v4 is louder than the newer v5 around Maya's note at 0:12.
  const v4Bytes = wav(30, { level: 0.5 }), v5Bytes = wav(30, { level: 0.35 });
  const v4 = write(path.join(home, 'Bounces', 'Glass Harbor Mix v4.wav'), v4Bytes);
  const v5 = write(path.join(home, 'Bounces', 'Glass Harbor Mix v5.wav'), v5Bytes);
  const stem = (name: string, hz: number) => write(path.join(home, 'Stems', name), wav(4, { level: 0.3, hz }));
  const stems = [stem('Bass.wav', 55), stem('Drums.wav', 110), stem('Lead Vocal.wav', 440), stem('Vocal Double.wav', 660)];
  const take = (n: number, level: number) => write(path.join(home, 'Takes', `Lead Vox take ${n}.wav`), wav(4, { level, hz: 330, channels: 1 }));
  const takes = [take(1, 0.4), take(2, 0.004), take(3, 0.45)];
  const reference = write(path.join(library, 'References', 'Reference Track.wav'), wav(30, { level: 0.6, hz: 180 }));
  const kick = write(path.join(library, 'Samples', 'Kick Punchy 92 BPM.wav'), wav(1, { level: 0.7, hz: 60, channels: 1 }));
  const kick2 = write(path.join(library, 'Samples', 'Kick Round 120 BPM.wav'), wav(1, { level: 0.7, hz: 50, channels: 1 }));

  const row = (id: string, filePath: string, modified: string, extra: Partial<MixFileRow> = {}): MixFileRow & { file_name: string } =>
    ({ id, file_path: filePath, file_name: path.basename(filePath), modified_at: modified, project_id: 'p1', local_status: 'synced', ...extra });
  const projectRows = [
    row('f-v4', v4, at(12, 50), { role: 'mix' }), row('f-v5', v5, at(14, 10), { role: 'mix' }),
    ...stems.map((file, n) => row(`f-stem-${n + 1}`, file, at(11, 0), { role: 'stem' })),
    ...takes.map((file, n) => row(`f-take-${n + 1}`, file, at(10, 10 + n), { role: 'vocal_take' })),
  ];
  const libraryRows: LibraryFile[] = [
    { id: 'l-ref', file_path: reference, file_name: 'Reference Track.wav', file_type: 'audio', bpm: null, key_note: null, duration: 30, role: 'reference', project_id: null, checksum: null },
    { id: 'l-kick', file_path: kick, file_name: 'Kick Punchy 92 BPM.wav', file_type: 'audio', bpm: 92, key_note: null, duration: 1, role: 'kick', project_id: null, checksum: null },
    { id: 'l-kick2', file_path: kick2, file_name: 'Kick Round 120 BPM.wav', file_type: 'audio', bpm: 120, key_note: null, duration: 1, role: 'kick', project_id: null, checksum: null },
  ];
  const projects: Record<string, { name: string; source: string }> = {
    p1: { name: 'Glass Harbor', source: als },
    p2: { name: 'Empty Room', source: path.join(empty, 'Empty Room.als') },
  };
  const filesOf = (projectId: string) => (projectId === 'p1' ? projectRows : []);
  const version = (id: string, label: string, hour: number, checksum: string) =>
    ({ id, label, created_at: at(hour, 0), file_size: 48_213, checksum, version_type: 'project', confirmed: 1 });
  const versions = [version('ver-4', 'Version 4', 14, 'c'.repeat(8)), version('ver-3', 'Version 3', 9, 'b'.repeat(8))];
  const versionsOf = (projectId: string) => (projectId === 'p1' ? versions : []);

  const MAYA = [{ versionId: 'pv-4', versionNumber: 4, notes: [
    { commentId: 'c1', author: 'Maya', text: 'vocal too loud in the chorus', timestampSeconds: 12, createdAt: at(13, 30), resolved: false },
  ] }];
  const published = { versionNumber: 4, fileName: 'Glass Harbor Mix v4.wav', checksum: sha(v4Bytes), publishedAt: at(13, 0), filePath: v4 };

  const log = createInsightLog({ now: () => NOW });
  log.record({ type: 'project_changed', projectId: 'p1', filePath: als, timestamp: at(14, 0), missingDependencies: ['Soothe2'] });
  log.record({ type: 'note_insight', projectId: 'p1', key: 'n1', author: 'Maya', versionId: 'pv-4', versionNumber: 4, count: 1, measuredAt: at(13, 31),
    notes: [{ seconds: 12, text: 'vocal too loud in the chorus' }] });

  // The Studio window's hint history: the follow-up hint main sent after Mix v5 was measured (followupHint.ts), 5 s
  // before the clock. current_hint runs the window's real hint code (companionHint.ts) over it; only the event is a fixture.
  let windowSilent = false;
  const windowHintEvents = recordEvent([], { type: FOLLOWUP_INSIGHT_TYPE, projectId: 'p1', filePath: v5, fileName: 'Glass Harbor Mix v5.wav',
    key: 'c1:5a5a5a5a5a5a', author: 'Maya', versionNumber: 4, noteSeconds: 12, loudnessDeltaLu: -3.04, truePeakDeltaDb: -2.9, caveats: [] }, NOW - 5000);

  const analyze = (filePath: string) => analyzeMixFile(filePath);
  const measure = (filePath: string, window: { startSeconds: number; endSeconds: number }) => analyzeMixFile(filePath, window);
  const mixRows = { projectFiles: filesOf, libraryFiles: () => [...projectRows, ...libraryRows] as MixFileRow[], analyze };
  const installedPlugins = { bundleNames: ['Pro-Q 3', 'Battery 4'], unreadableFolders: [] };

  // The Room: Maya's harmony on pinned mix v1, served by a fake Room API with real checksum checks.
  const roomBytes = wav(2, { level: 0.25, hz: 523 });
  const room = { roomId: 'room-1', cloudProjectId: 'cloud-p1', versionId: 'pin-v1' };
  const roomRequest = async (body: Record<string, unknown>) => body.action === 'sync'
    ? { status: 200, data: { ...room, projectId: room.cloudProjectId, versionNumber: 1, isHost: true, nextAfter: 1, events: [
      { id: ROOM_EVENT_ID, type: 'variation', contributed: true, versionId: room.versionId, author: 'Maya', track: 'Harmony', sha256: sha(roomBytes), fileName: 'Harmony (Maya).wav' },
    ] } }
    : { status: 200, data: { bytes: roomBytes.buffer.slice(roomBytes.byteOffset, roomBytes.byteOffset + roomBytes.byteLength), sha256: sha(roomBytes) } };
  const roomFolder = path.join(base, 'Studio', 'room-receipts');

  const full = createAgentCommandExecutor({
    session: () => 'session-fixture', now: () => NOW,
    project: id => projects[id] ?? null,
    versions: versionsOf, versionHistory: versionsOf,
    versionPair: (id, first, second) => versionsOf(id).filter(v => v.id === first || v.id === second),
    recentProjects: () => [{ id: 'p1', project_name: 'Glass Harbor' }],
    files: filesOf,
    // Stub: the real builder reads the database and writes a handoff folder (buildPortableHandoff).
    package: async id => (id === 'p1' ? { root: path.join(home, 'Wavi Handoff', 'FL Studio'), assets: 4 } : null),
    // Stub: the real calls go to the Wavi API.
    links: {
      preview: async () => ({ fingerprint: 'fixture-link-plan', summary: 'Studio would publish Glass Harbor Mix v5.wav as a private review version.' }),
      create: async () => ({ summary: 'Created an invite-only Project Link for Glass Harbor. No invitations were sent.', evidence: ['link-fixture-1'] }),
      analytics: async (_id, _link, projectDownloads) => ({ summary: 'Project Link link-fixture-1: 3 plays, 1 download.', evidence: ['link-fixture-1'],
        ...(projectDownloads ? { downloads: 1, linkCount: 1 } : {}) }),
    },
    // Stub: main.ts asks Ableton Live through the control surface; this is its observed answer's wording.
    openAbleton: async source => ({ summary: `Ableton Live confirmed the active set: ${path.basename(source)}.`, evidence: [path.basename(source)] }),
    roomContribution: (projectId, author, track, current) => projectId !== 'p1'
      ? Promise.resolve({ status: 'unavailable' as const, reason: 'Open and bind the pinned Room first.' })
      : findRoomContribution(room, author, track, current, roomRequest, async (name, bytes) => write(path.join(roomFolder, 'wav-1', name), Buffer.from(bytes))),
    manifest: async projectId => {
      const project = projects[projectId];
      if (!project) return { status: 'not_found', reason: 'Project not found in this Studio library.' };
      const folder = path.dirname(project.source);
      return buildManifestFromDisk({
        dawId: 'ableton', projectName: project.name, projectFilePath: project.source, installedPlugins, now: () => new Date(NOW),
        indexedFiles: filesOf(projectId).map(file => ({ fileName: file.file_name, relativePath: path.relative(folder, file.file_path).split(path.sep).join('/'),
          role: file.role ?? null, status: file.local_status ?? null })),
      });
    },
    reviewVersions: async projectId => (projectId === 'p1' ? MAYA : []),
    sampleLibrary: () => libraryRows,
    recipes: createRecipeService({
      project: id => (projects[id] ? { name: projects[id].name, projectFilePath: projects[id].source, dawId: 'ableton' } : null),
      inboxFolder: null, installedPlugins: async () => installedPlugins, now: () => new Date(NOW),
    }),
    mixCheck: mixRows, takeReview: { projectFiles: filesOf, analyze, now: () => NOW }, mixVersions: { projectFiles: filesOf, analyze },
    insights: projectId => log.snapshot(projectId),
    matchIntent: async (text: string) => matchAgentIntent(text),
    noteFollowup: { published: (_p, versionId) => (versionId === 'pv-4' ? published : null), hash: sha256File, probe: probeMixFile, measure },
    sendReadiness: { analyze, measure, publishedAs: (_p, checksum) => (checksum === published.checksum
      ? [{ versionNumber: 4, fileName: published.fileName, publishedAt: published.publishedAt }] : []) },
    // Stub: main.ts asks the Studio window (remoteIntentBridge createRendererHintReader); this runs the window's answer here.
    currentHint: async (projectId, projectName, depth) => answerCompanionHint(windowHintEvents, { projectId, projectName, depth }, NOW),
    // Stub: main.ts asks the Studio window (remoteIntentBridge createRendererHintDismisser); this runs the window's answer
    // here, recording in the window's real dismissal store. `windowSilent` stands for a window that does not answer.
    dismissHint: async request => {
      if (windowSilent) throw new Error('The Studio window did not answer in time.');
      return answerDismissHint(windowHintEvents, request, NOW);
    },
  });
  // Only what every Studio has: shows the "unavailable" and "unsupported" answers of tools whose integration is off.
  // Not used for list_recent_projects or find_room_contribution: main.ts always wires both, and their "unsupported"
  // answer without them is not in the statuses Studio advertises for those tools, so the companion would refuse it.
  const bare = createAgentCommandExecutor({
    session: () => 'session-fixture', now: () => NOW, project: id => projects[id] ?? null,
    versions: versionsOf, files: filesOf, package: async () => null,
  });
  const signedOut = createAgentCommandExecutor({
    session: () => null, now: () => NOW, project: id => projects[id] ?? null, versions: versionsOf, files: filesOf, package: async () => null,
  });
  const entry = (agentCommand: typeof full) => createStudioActionExecutor({
    navigateToComment: async () => ({ status: 'unavailable', reason: 'Not part of this contract.' }),
    playLatestMix: async () => ({ status: 'unavailable', reason: 'Not part of this contract.' }),
    runSavedSkill: () => ({ status: 'not_found', reason: 'Not part of this contract.' }) as never,
    agentCommand,
  });
  const executors = { full: entry(full), bare: entry(bare), signedOut: entry(signedOut) };

  const tokens = new Map<string, string>();
  const cases: ReceiptCase[] = [];
  const run = async (id: string, tool: AgentCommand, args: Record<string, string>,
    options: { executor?: keyof typeof executors; stub?: string } = {}) => {
    // The same bytes the bridge writes and the companion reads.
    const result = JSON.parse(JSON.stringify(await executors[options.executor ?? 'full']({ version: 1, tool, arguments: args })));
    if (result.status === 'preview' && typeof result.approval?.token === 'string') {
      tokens.set(result.approval.token, `approval-token-${tokens.size + 1}`);
    }
    cases.push({ id, tool, arguments: args, confirming: args.approvalToken !== undefined, outcome: outcomeOf(result.status),
      ...(options.stub ? { stubbedDependency: options.stub } : {}), result });
    return result;
  };
  const p1 = { projectId: 'p1' }, p2 = { projectId: 'p2' }, missing = { projectId: 'p-missing' };

  // Index lookups.
  await run('find_latest_version.success', 'find_latest_version', p1);
  await run('find_latest_version.not_found', 'find_latest_version', p2);
  await run('find_latest_version.unknown_project', 'find_latest_version', missing);
  await run('find_latest_version.signed_out', 'find_latest_version', p1, { executor: 'signedOut' });
  await run('diff_versions.success', 'diff_versions', p1);
  await run('diff_versions.since', 'diff_versions', { ...p1, since: at(12, 0) });
  await run('diff_versions.not_found', 'diff_versions', p2);
  await run('diff_versions.same_version', 'diff_versions', { ...p1, firstVersionId: 'ver-4', secondVersionId: 'ver-4' });
  await run('find_stem.success', 'find_stem', { ...p1, role: 'bass' });
  await run('find_stem.ambiguous', 'find_stem', { ...p1, role: 'vocal' });
  await run('find_stem.not_found', 'find_stem', { ...p1, role: 'kazoo' });
  await run('list_stems.success', 'list_stems', { ...p1, role: 'vocal' });
  await run('list_stems.not_found', 'list_stems', { ...p1, role: 'kazoo' });
  await run('list_recent_projects.success', 'list_recent_projects', {}, { stub: 'recentProjects' });
  await run('list_unresolved_comments.unsupported', 'list_unresolved_comments', p1);
  // Integrations.
  await run('open_in_ableton.success', 'open_in_ableton', p1, { stub: 'openAbleton' });
  await run('open_in_ableton.unsupported', 'open_in_ableton', p1, { executor: 'bare' });
  await run('link_listener_analytics.success', 'link_listener_analytics', p1, { stub: 'links' });
  await run('link_listener_analytics.unavailable', 'link_listener_analytics', p1, { executor: 'bare' });
  await run('download_activity.unsupported', 'download_activity', p1, { stub: 'links' });
  const link = await run('create_private_link.preview', 'create_private_link', { ...p1, allowDownload: 'false' }, { stub: 'links' });
  await run('create_private_link.denied_past_expiry', 'create_private_link', { ...p1, expiresAt: at(9, 0) });
  await run('create_private_link.confirmed', 'create_private_link', { ...p1, approvalToken: link.approval.token }, { stub: 'links' });
  await run('create_private_link.expired', 'create_private_link', { ...p1, approvalToken: link.approval.token }, { stub: 'links' });
  const fl = await run('prepare_fl_studio_package.preview', 'prepare_fl_studio_package', p1);
  await run('prepare_fl_studio_package.confirmed', 'prepare_fl_studio_package', { ...p1, approvalToken: fl.approval.token }, { stub: 'package' });
  const flBare = await run('prepare_fl_studio_package.preview_without_builder', 'prepare_fl_studio_package', p1, { executor: 'bare' });
  await run('prepare_fl_studio_package.unavailable', 'prepare_fl_studio_package', { ...p1, approvalToken: flBare.approval.token }, { executor: 'bare' });
  // People.
  await run('find_room_contribution.maya', 'find_room_contribution', { ...p1, author: 'Maya', track: 'Harmony' });
  await run('find_room_contribution.bob_not_found', 'find_room_contribution', { ...p1, author: 'Bob', track: 'Harmony' });
  await run('find_room_contribution.unbound_room', 'find_room_contribution', { ...p2, author: 'Maya', track: 'Harmony' });
  await run('collaborator_activity.maya', 'collaborator_activity', { ...p1, author: 'Maya' });
  await run('collaborator_activity.bob_not_found', 'collaborator_activity', { ...p1, author: 'Bob' });
  await run('collaborator_activity.unavailable', 'collaborator_activity', { ...p1, author: 'Maya' }, { executor: 'bare' });
  // Project intelligence.
  await run('project_summary.success', 'project_summary', p1);
  await run('project_summary.unavailable', 'project_summary', p1, { executor: 'bare' });
  await run('missing_dependencies.success', 'missing_dependencies', p1);
  await run('missing_dependencies.unreadable_set', 'missing_dependencies', p2);
  await run('cross_daw_blockers.success', 'cross_daw_blockers', { ...p1, targetDaw: 'fl-studio' });
  await run('cross_daw_blockers.all_targets', 'cross_daw_blockers', p1);
  await run('find_samples.success', 'find_samples', { ...p1, role: 'kick' });
  await run('find_samples.unknown_role', 'find_samples', { ...p1, role: 'kazoo' });
  await run('find_samples.unavailable', 'find_samples', p1, { executor: 'bare' });
  await run('check_plugin_recipe.success', 'check_plugin_recipe', { ...p1, track: 'Lead Vox', targetDaw: 'reaper' });
  await run('check_plugin_recipe.track_not_found', 'check_plugin_recipe', { ...p1, track: 'Kazoo', targetDaw: 'reaper' });
  await run('check_plugin_recipe.unavailable', 'check_plugin_recipe', { ...p1, track: 'Lead Vox', targetDaw: 'reaper' }, { executor: 'bare' });
  // Measurements.
  await run('check_mix.success', 'check_mix', p1);
  await run('check_mix.target', 'check_mix', { ...p1, target: 'spotify' });
  await run('check_mix.not_found', 'check_mix', p2);
  await run('check_mix.unavailable', 'check_mix', p1, { executor: 'bare' });
  await run('compare_mix_to_reference.success', 'compare_mix_to_reference', { ...p1, reference: 'Reference Track' });
  await run('compare_mix_to_reference.not_found', 'compare_mix_to_reference', { ...p1, reference: 'Nonexistent Song' });
  await run('compare_mix_versions.success', 'compare_mix_versions', p1);
  await run('compare_mix_versions.not_found', 'compare_mix_versions', p2);
  await run('check_delivery.success', 'check_delivery', p1);
  await run('check_delivery.mastering', 'check_delivery', { ...p1, preset: 'mastering' });
  await run('check_delivery.unknown_preset', 'check_delivery', { ...p1, preset: 'apple' });
  await run('check_delivery.not_found', 'check_delivery', p2);
  await run('check_stems.success', 'check_stems', p1);
  await run('check_stems.not_found', 'check_stems', p2);
  await run('review_takes.success', 'review_takes', p1);
  await run('review_takes.not_found', 'review_takes', p2);
  // What Studio noticed and the fix list.
  await run('recent_insights.success', 'recent_insights', p1);
  await run('recent_insights.empty', 'recent_insights', p2);
  await run('recent_insights.unavailable', 'recent_insights', p1, { executor: 'bare' });
  await run('next_fixes.success', 'next_fixes', p1);
  await run('next_fixes.empty', 'next_fixes', p2);
  // Follow-ups, reply drafts, send checks and send packages, named and unnamed.
  await run('note_followup.maya', 'note_followup', { ...p1, author: 'Maya' });
  await run('note_followup.unnamed', 'note_followup', p1);
  await run('note_followup.bob_not_found', 'note_followup', { ...p1, author: 'Bob' });
  await run('note_followup.no_notes', 'note_followup', p2);
  await run('note_followup.unavailable', 'note_followup', p1, { executor: 'bare' });
  await run('draft_note_reply.maya', 'draft_note_reply', { ...p1, author: 'Maya' });
  await run('draft_note_reply.bob_not_found', 'draft_note_reply', { ...p1, author: 'Bob' });
  await run('draft_note_reply.unavailable', 'draft_note_reply', p1, { executor: 'bare' });
  await run('send_readiness.maya', 'send_readiness', { ...p1, author: 'Maya', version: '5' });
  await run('send_readiness.unnamed', 'send_readiness', p1);
  await run('send_readiness.bob', 'send_readiness', { ...p1, author: 'Bob' });
  await run('send_readiness.wrong_version', 'send_readiness', { ...p1, version: '9' });
  await run('send_readiness.not_found', 'send_readiness', p2);
  await run('send_readiness.unavailable', 'send_readiness', p1, { executor: 'bare' });
  await run('project_changes.success', 'project_changes', p1);
  await run('project_changes.wrong_version', 'project_changes', { ...p1, version: '9' });
  await run('project_changes.not_found', 'project_changes', p2);
  await run('project_changes.unavailable', 'project_changes', p1, { executor: 'bare' });
  // The desktop composer's hint for the companion's chip: the follow-up with its project-scoped reply command, the same after
  // the companion dismissed it, none, no window.
  const shownHint = await run('current_hint.followup', 'current_hint', p1, { stub: 'currentHint' });
  // The companion dismissed that hint: Studio skips it, and with no other hint for the project says so.
  await run('current_hint.after_dismissal', 'current_hint', { ...p1, dismissed: shownHint.receipt.hint.id }, { stub: 'currentHint' });
  await run('current_hint.none', 'current_hint', p2, { stub: 'currentHint' });
  await run('current_hint.unavailable', 'current_hint', p1, { executor: 'bare' });
  // The companion dismisses the hint it was shown, and Studio's desktop composer stops showing it: dismissed, then the
  // same again (nothing changed), an id Studio never issued, the right id for another project, and a window that does
  // not answer. After it, current_hint with no companion dismissals says the hint was dismissed in the companion; once the
  // producer has dismissed it with the desktop composer's own button instead, it says Wavi Studio.
  windowSilent = true;
  await run('dismiss_hint.unavailable', 'dismiss_hint', { ...p1, hintId: shownHint.receipt.hint.id }, { stub: 'dismissHint' });
  windowSilent = false;
  await run('dismiss_hint.dismissed', 'dismiss_hint', { ...p1, hintId: shownHint.receipt.hint.id }, { stub: 'dismissHint' });
  await run('dismiss_hint.already_dismissed', 'dismiss_hint', { ...p1, hintId: shownHint.receipt.hint.id }, { stub: 'dismissHint' });
  await run('dismiss_hint.unknown_id', 'dismiss_hint', { ...p1, hintId: 'hint_0000000000000000' });
  await run('dismiss_hint.other_project', 'dismiss_hint', { ...p2, hintId: shownHint.receipt.hint.id });
  await run('current_hint.dismissed_in_companion', 'current_hint', p1, { stub: 'currentHint' });
  clearHintDismissals();
  const onDesktop = deriveCompanionHint(windowHintEvents, { id: 'p1', project_name: 'Glass Harbor' }, NOW, text => { const intent = matchAgentIntent(text); return !!intent && 'tool' in intent; });
  if (onDesktop) dismissOnDesktop(onDesktop.id, onDesktop.at);
  await run('current_hint.dismissed_in_studio', 'current_hint', p1, { stub: 'currentHint' });
  const maya = await run('prepare_send_package.maya_preview', 'prepare_send_package', { ...p1, author: 'Maya', version: '5' });
  await run('prepare_send_package.wrong_project_token', 'prepare_send_package', { ...p2, approvalToken: maya.approval.token });
  await run('prepare_send_package.maya_confirmed', 'prepare_send_package', { ...p1, approvalToken: maya.approval.token });
  await run('prepare_send_package.maya_reused_token', 'prepare_send_package', { ...p1, approvalToken: maya.approval.token });
  const bob = await run('prepare_send_package.bob_preview', 'prepare_send_package', { ...p1, author: 'Bob', version: '5' });
  await run('prepare_send_package.bob_confirmed', 'prepare_send_package', { ...p1, approvalToken: bob.approval.token });
  const unnamed = await run('prepare_send_package.unnamed_preview', 'prepare_send_package', p1);
  await run('prepare_send_package.unnamed_confirmed', 'prepare_send_package', { ...p1, approvalToken: unnamed.approval.token });
  await run('prepare_send_package.not_found', 'prepare_send_package', p2);
  await run('prepare_send_package.unavailable', 'prepare_send_package', p1, { executor: 'bare' });

  // Every file the fixture holds now, written by the fixture or by Studio inside it. Only their checksums may appear.
  const fixtureChecksums: string[] = [];
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else fixtureChecksums.push(sha(fs.readFileSync(full)));
    }
  };
  walk(base);

  const normalize = (text: string) => {
    let out = text.split(base).join(FIXTURE_ROOT);
    for (const [token, stand] of tokens) out = out.split(token).join(stand);
    return out;
  };
  const contract: ReceiptContract = {
    schema: 'wavi.agent-receipts/1',
    generator: 'scripts/agent-receipts.mts (npx tsx scripts/agent-receipts.mts)',
    clock: new Date(NOW).toISOString(),
    timeZone: 'UTC',
    fixtureRoot: FIXTURE_ROOT,
    fixtureIds: FIXTURE_IDS,
    capabilities: studioCapabilities([{ id: 'p1', name: 'Glass Harbor' }, { id: 'p2', name: 'Empty Room' }]),
    receipts: [...cases].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
  const json = normalize(JSON.stringify(sortKeys(contract), null, 2)) + '\n';
  return { contract: JSON.parse(json), json, fixtureChecksums: [...new Set(fixtureChecksums)].sort() };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { json, contract } = await generateAgentReceipts();
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(CONTRACT_PATH) ? fs.readFileSync(CONTRACT_PATH, 'utf8') : '';
    if (current !== json) {
      console.error(`${path.relative(REPO, CONTRACT_PATH)} is stale. Regenerate it with: npx tsx scripts/agent-receipts.mts`);
      process.exit(1);
    }
    console.log(`${path.relative(REPO, CONTRACT_PATH)} is current (${contract.receipts.length} receipts).`);
  } else {
    fs.mkdirSync(path.dirname(CONTRACT_PATH), { recursive: true });
    fs.writeFileSync(CONTRACT_PATH, json);
    console.log(`Wrote ${path.relative(REPO, CONTRACT_PATH)} (${contract.receipts.length} receipts).`);
  }
  // The send package and Room lookups can leave the analyser pool or timers; nothing here needs to keep running.
  process.exit(0);
}
