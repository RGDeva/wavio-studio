import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { SETTLE_POLL_MS } from '../mixCheck/bounceInsight';
import { buildManifestFromDisk } from '../projectManifest/readProject';
import { buildProjectManifest, type ProjectManifest } from '../projectManifest/manifest';
import { inspectAbletonXml } from '../projectManifest/inspection';
import type { InstalledPluginInventory } from '../projectManifest/pluginInventory';
import { matchAgentIntent } from '../../src/lib/agentIntent';
import { MISSING_PLUGINS_COMMAND, SETTLE_MS, deriveHint, recordEvent } from '../../src/lib/proactiveHints';
import {
  MAX_PROJECT_BYTES, MAX_WAIT_MS, QUIET_MS, createMissingOnSave, missingFromManifest, saveCandidate,
  type ManifestOrFailure, type MissingOnSaveDeps, type MissingOnSaveEvent,
} from './missingOnSave';

const FIXTURE = fs.readFileSync(path.join(__dirname, '..', 'projectManifest', 'fixtures', 'glass-harbor-mini.als.xml'), 'utf8');
const FILE = '/Music/Glass Harbor/Glass Harbor.als';
const save = (filePath = FILE, overrides: Record<string, unknown> = {}) =>
  ({ type: 'project_changed', filePath, projectId: 'p1', timestamp: 'x', ...overrides });
// Pro-Q 3 and Battery 4 are installed; Soothe2 is not.
const INSTALLED: InstalledPluginInventory = { bundleNames: ['Battery 4', 'FabFilter Pro-Q 3'], unreadableFolders: [] };

/** A real manifest from the Live Set fixture. `present` lists the audio references found on disk. */
function liveSetManifest(options: { inventory?: InstalledPluginInventory | null; present?: string[] } = {}): ProjectManifest {
  const present = options.present ?? ['Samples/Recorded/Lead Vox 0001.wav'];
  return buildProjectManifest({
    dawId: 'ableton', projectName: 'Glass Harbor', inspection: inspectAbletonXml(FIXTURE), indexedFiles: [],
    installedPlugins: options.inventory === undefined ? INSTALLED : options.inventory,
    audioReferenceExists: storedPath => present.includes(storedPath),
    generatedAt: '2026-12-24T00:00:00.000Z',
  });
}

/** Logic is not a format Wavi reads: the manifest says so and lists no plugins. */
const unreadableManifest = (indexedMissing = false): ProjectManifest => buildProjectManifest({
  dawId: 'logic', projectName: 'Night Drive', inspection: null, inspectionUnavailableReason: 'Wavi does not read Logic projects.',
  indexedFiles: indexedMissing ? [{ fileName: 'Vox.wav', role: 'stem', status: 'missing' }] : [],
  installedPlugins: INSTALLED, generatedAt: '2026-12-24T00:00:00.000Z',
});

/** Fake clock and disk. `manifests` answers successive reads, the last one repeating. */
function harness(options: { manifests?: ManifestOrFailure[]; sizes?: (number | null)[]; onSleep?: (clock: number) => void } = {}) {
  let clock = 0;
  let reads = 0;
  let sizeReads = 0;
  const sent: MissingOnSaveEvent[] = [];
  const manifests = options.manifests ?? [liveSetManifest()];
  const manifest = vi.fn(async () => manifests[Math.min(reads++, manifests.length - 1)]);
  const deps: MissingOnSaveDeps = {
    now: () => clock,
    sleep: async ms => { clock += ms; options.onSleep?.(clock); },
    size: async () => {
      const sizes = options.sizes ?? [40_000];
      return sizes[Math.min(sizeReads++, sizes.length - 1)];
    },
    manifest,
    send: event => sent.push(event),
  };
  return { deps, sent, manifest, advance: (ms: number) => { clock += ms; }, time: () => clock, check: createMissingOnSave(deps) };
}

describe('which events start a check', () => {
  it('reads saves of indexed project files only, and never its own follow-up event', () => {
    expect(saveCandidate(save())).toEqual({ projectId: 'p1', filePath: FILE });
    expect(saveCandidate(save(FILE, { type: 'project_added' }))).toBeNull();
    expect(saveCandidate(save(FILE, { projectId: undefined }))).toBeNull();
    expect(saveCandidate(save(''))).toBeNull();
    expect(saveCandidate(save(FILE, { missingDependencies: ['Soothe2 (oeksound)'] }))).toBeNull();
    expect(saveCandidate(null)).toBeNull();
  });
});

describe('what counts as evidence', () => {
  it('lists likely missing plugins and audio references not on disk, sorted', () => {
    expect(missingFromManifest(liveSetManifest())).toEqual(['Harmony_Maya_v2.wav', 'Soothe2 (oeksound)']);
  });

  it('answers an empty list when the readable project has nothing missing', () => {
    const complete = liveSetManifest({
      inventory: { bundleNames: [...INSTALLED.bundleNames, 'Soothe2'], unreadableFolders: [] },
      present: ['Samples/Recorded/Lead Vox 0001.wav', 'Samples/Imported/Harmony_Maya_v2.wav'],
    });
    expect(missingFromManifest(complete)).toEqual([]);
  });

  it('answers null for a format Wavi cannot read, even when indexed files are missing', () => {
    expect(missingFromManifest(unreadableManifest())).toBeNull();
    expect(missingFromManifest(unreadableManifest(true))).toBeNull();
  });

  it('never guesses a plugin is missing when installed plugins were not scanned', () => {
    // Off macOS, or with no inventory, only the audio reference is evidence.
    expect(missingFromManifest(liveSetManifest({ inventory: null }))).toEqual(['Harmony_Maya_v2.wav']);
    expect(missingFromManifest(liveSetManifest({ inventory: { bundleNames: [], unreadableFolders: ['~/Library/Audio/Plug-Ins/VST3'] } })))
      .toEqual(['Harmony_Maya_v2.wav']);
  });

  it('leaves indexed files that went missing out of a save hint', () => {
    const manifest = buildProjectManifest({
      dawId: 'ableton', projectName: 'Glass Harbor', inspection: inspectAbletonXml(FIXTURE),
      indexedFiles: [{ fileName: 'Old Bounce.wav', role: 'mix', status: 'missing' }],
      installedPlugins: { bundleNames: ['Battery 4', 'FabFilter Pro-Q 3', 'Soothe2'], unreadableFolders: [] },
      audioReferenceExists: () => true, generatedAt: '2026-12-24T00:00:00.000Z',
    });
    expect(missingFromManifest(manifest)).toEqual([]);
  });
});

describe('settle', () => {
  it('reads once per settled save, however many writes the DAW made', async () => {
    const h = harness();
    const first = h.check.handle(save());
    // Two more writes land while the first is still settling.
    h.advance(500);
    void h.check.handle(save());
    h.advance(500);
    void h.check.handle(save());
    await first;
    expect(h.manifest).toHaveBeenCalledTimes(1);
    expect(h.manifest).toHaveBeenCalledWith('p1', FILE);
    expect(h.sent).toEqual([{
      type: 'project_changed', filePath: FILE, projectId: 'p1',
      missingDependencies: ['Harmony_Maya_v2.wav', 'Soothe2 (oeksound)'], timestamp: expect.any(String),
    }]);
    // It waited for quiet after the last write, then for one stable size poll.
    expect(h.time()).toBeGreaterThanOrEqual(1000 + QUIET_MS + SETTLE_POLL_MS);
  });

  it('reads again when a write lands while the file settles', async () => {
    let check: ReturnType<typeof createMissingOnSave> | null = null;
    let wrote = false;
    const h = harness({ onSleep: clock => {
      // The DAW writes again during the size poll, after the quiet wait ended.
      if (!wrote && clock >= QUIET_MS + SETTLE_POLL_MS) { wrote = true; void check!.handle(save()); }
    } });
    check = h.check;
    await h.check.handle(save());
    expect(h.manifest).toHaveBeenCalledTimes(1);
    expect(h.time()).toBeGreaterThanOrEqual(2 * QUIET_MS + 2 * SETTLE_POLL_MS);
    expect(h.sent).toHaveLength(1);
  });

  it('sends nothing when the file vanishes, keeps growing, or is too large to read in the background', async () => {
    const gone = harness({ sizes: [null] });
    await gone.check.handle(save());
    expect(gone.manifest).not.toHaveBeenCalled();
    let size = 1000;
    const growing = harness();
    growing.deps.size = async () => (size += 1000);
    await createMissingOnSave(growing.deps).handle(save());
    expect(growing.manifest).not.toHaveBeenCalled();
    expect(growing.time()).toBeLessThanOrEqual(MAX_WAIT_MS + QUIET_MS + SETTLE_POLL_MS);
    const huge = harness({ sizes: [MAX_PROJECT_BYTES + 1] });
    await huge.check.handle(save());
    expect(huge.manifest).not.toHaveBeenCalled();
    expect([...gone.sent, ...growing.sent, ...huge.sent]).toEqual([]);
  });
});

describe('change detection', () => {
  it('sends once per change of the missing set, not on every save', async () => {
    const complete = liveSetManifest({ inventory: { bundleNames: [...INSTALLED.bundleNames, 'Soothe2'], unreadableFolders: [] } });
    const h = harness({ manifests: [liveSetManifest(), liveSetManifest(), complete, liveSetManifest()] });
    for (let i = 0; i < 4; i++) {
      await h.check.handle(save());
      h.advance(60_000);
    }
    expect(h.manifest).toHaveBeenCalledTimes(4);
    // Save 1 reports two items, save 2 repeats them (quiet), save 3 leaves only the WAV, save 4 brings Soothe2 back.
    expect(h.sent.map(event => event.missingDependencies)).toEqual([
      ['Harmony_Maya_v2.wav', 'Soothe2 (oeksound)'],
      ['Harmony_Maya_v2.wav'],
      ['Harmony_Maya_v2.wav', 'Soothe2 (oeksound)'],
    ]);
  });

  it('sends an empty list once when a file that had missing items is saved clean', async () => {
    const clean = liveSetManifest({
      inventory: { bundleNames: [...INSTALLED.bundleNames, 'Soothe2'], unreadableFolders: [] },
      present: ['Samples/Recorded/Lead Vox 0001.wav', 'Samples/Imported/Harmony_Maya_v2.wav'],
    });
    const h = harness({ manifests: [liveSetManifest(), clean, clean] });
    for (let i = 0; i < 3; i++) {
      await h.check.handle(save());
      h.advance(60_000);
    }
    // The clean save tells the insight log the older list is history; a second clean save is quiet.
    expect(h.sent.map(event => event.missingDependencies)).toEqual([['Harmony_Maya_v2.wav', 'Soothe2 (oeksound)'], []]);
    expect(h.sent[1]).toMatchObject({ type: 'project_changed', projectId: 'p1' });
    // The composer offers no hint for it: nothing is missing.
    const hintFor = (event: MissingOnSaveEvent) => deriveHint(recordEvent([], event, 0), { now: SETTLE_MS + 1, projects: [{ id: 'p1', project_name: 'Glass Harbor' }],
      dismissed: new Set(), quiet: { busy: false, approvalPending: false, choicePending: false, inputHasText: false }, hasRoute: () => true });
    expect(hintFor(h.sent[0])?.text).toBe('Glass Harbor was saved with 2 missing items. See which?');
    expect(hintFor(h.sent[1])).toBeNull();
  });

  it('remembers each file separately and forgets everything on reset', async () => {
    const h = harness();
    await h.check.handle(save());
    await h.check.handle(save('/Music/Other/Other.als', { projectId: 'p2' }));
    await h.check.handle(save());
    expect(h.sent.map(event => event.projectId)).toEqual(['p1', 'p2']);
    h.check.reset();
    await h.check.handle(save());
    expect(h.sent.map(event => event.projectId)).toEqual(['p1', 'p2', 'p1']);
  });

  it('never sends an empty list for a file that never had missing items, and a later missing item after a clean save is news', async () => {
    const clean = liveSetManifest({
      inventory: { bundleNames: [...INSTALLED.bundleNames, 'Soothe2'], unreadableFolders: [] },
      present: ['Samples/Recorded/Lead Vox 0001.wav', 'Samples/Imported/Harmony_Maya_v2.wav'],
    });
    const h = harness({ manifests: [clean, clean, liveSetManifest()] });
    await h.check.handle(save());
    await h.check.handle(save());
    expect(h.sent).toEqual([]);
    await h.check.handle(save());
    expect(h.sent).toHaveLength(1);
  });
});

describe('observer', () => {
  it('hands each settled manifest to the observer, even when nothing is missing or the list repeats, and survives its errors', async () => {
    const clean = liveSetManifest({
      inventory: { bundleNames: [...INSTALLED.bundleNames, 'Soothe2'], unreadableFolders: [] },
      present: ['Samples/Recorded/Lead Vox 0001.wav', 'Samples/Imported/Harmony_Maya_v2.wav'],
    });
    const h = harness({ manifests: [clean, liveSetManifest(), liveSetManifest(), { status: 'not_found', reason: 'gone' }] });
    const seen: string[] = [];
    h.deps.observe = (projectId, manifest) => { seen.push(`${projectId}:${manifest.projectName}`); throw new Error('observer broke'); };
    const check = createMissingOnSave(h.deps);
    for (let i = 0; i < 4; i++) await check.handle(save());
    // A failed read is not a manifest, so the observer sees three, and its throw never stops the hint.
    expect(seen).toEqual(['p1:Glass Harbor', 'p1:Glass Harbor', 'p1:Glass Harbor']);
    expect(h.sent).toHaveLength(1);
  });
});

describe('unreadable', () => {
  it('sends nothing for a format Wavi cannot read or a manifest failure, and does not reset the last list', async () => {
    const h = harness({ manifests: [liveSetManifest(), unreadableManifest(true), { status: 'not_found', reason: 'Project not found in this Studio library.' }, liveSetManifest()] });
    for (let i = 0; i < 4; i++) await h.check.handle(save());
    // Only the first save is news: the unreadable reads in between neither speak nor make the fourth look new.
    expect(h.sent).toHaveLength(1);
    expect(h.manifest).toHaveBeenCalledTimes(4);
  });

  it('logs and stays quiet when the read throws', async () => {
    const log = vi.fn();
    const h = harness();
    h.deps.manifest = async () => { throw new Error('disk on fire'); };
    h.deps.log = log;
    await createMissingOnSave(h.deps).handle(save());
    expect(h.sent).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('disk on fire'));
  });
});

describe('end to end with a real Live Set on disk', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wavi-missing-on-save-'));
  afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

  it('turns a saved .als with a removed plugin and a missing sample into the composer hint', async () => {
    const projectFile = path.join(folder, 'Glass Harbor.als');
    fs.writeFileSync(projectFile, gzipSync(Buffer.from(FIXTURE)));
    fs.mkdirSync(path.join(folder, 'Samples', 'Recorded'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'Samples', 'Recorded', 'Lead Vox 0001.wav'), 'audio');
    let clock = 0;
    const sent: MissingOnSaveEvent[] = [];
    const check = createMissingOnSave({
      now: () => clock,
      sleep: async ms => { clock += ms; },
      size: async filePath => fs.statSync(filePath).size,
      // The same reader the missing_dependencies command uses.
      manifest: async (_projectId, filePath) => buildManifestFromDisk({
        dawId: 'ableton', projectName: 'Glass Harbor', projectFilePath: filePath, indexedFiles: [], installedPlugins: INSTALLED,
      }),
      send: event => sent.push(event),
    });
    await check.handle({ type: 'project_changed', filePath: projectFile, projectId: 'p1', timestamp: 'x' });
    expect(sent).toHaveLength(1);
    expect(sent[0].missingDependencies).toEqual(['Harmony_Maya_v2.wav', 'Soothe2 (oeksound)']);

    // The event crosses IPC as plain JSON and lands in the composer's hint logic.
    const payload = JSON.parse(JSON.stringify(sent[0]));
    const T = 1_000_000;
    const events = recordEvent([], payload, T);
    const routes = (command: string) => { const intent = matchAgentIntent(command); return !!intent && 'tool' in intent; };
    const hint = deriveHint(events, {
      now: T + SETTLE_MS, projects: [{ id: 'p1', project_name: 'Glass Harbor' }], dismissed: new Set(),
      quiet: { busy: false, approvalPending: false, choicePending: false, inputHasText: false }, hasRoute: routes,
    });
    expect(hint).toMatchObject({
      projectId: 'p1',
      text: 'Glass Harbor was saved with 2 missing items. See which?',
      command: MISSING_PLUGINS_COMMAND,
      reason: 'The save of Glass Harbor.als reported: Harmony_Maya_v2.wav, Soothe2 (oeksound).',
    });
  });

  it('attaches nothing for a Logic project, which Wavi does not read', async () => {
    const projectFile = path.join(folder, 'Night Drive.logicx');
    fs.writeFileSync(projectFile, 'not a format Wavi parses');
    const sent: MissingOnSaveEvent[] = [];
    let clock = 0;
    await createMissingOnSave({
      now: () => clock, sleep: async ms => { clock += ms; }, size: async filePath => fs.statSync(filePath).size,
      manifest: async (_projectId, filePath) => buildManifestFromDisk({
        dawId: 'logic', projectName: 'Night Drive', projectFilePath: filePath, indexedFiles: [], installedPlugins: INSTALLED,
      }),
      send: event => sent.push(event),
    }).handle({ type: 'project_changed', filePath: projectFile, projectId: 'p1', timestamp: 'x' });
    expect(sent).toEqual([]);
  });
});
