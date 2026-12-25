import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentCommandExecutor } from '../agentCommands';
import type { MixAnalysis } from '../mixCheck/analysis';
import type { MixFileRow } from '../mixCheck/mixCheck';
import type { ReviewVersion } from '../reviewNotes';
import { matchAgentIntent } from '../../src/lib/agentIntent';
import { createInsightLog } from './insightLog';
import type { PublishedRender } from './noteFollowup';
import {
  CHECKLIST_FILE, OUTBOX_FOLDER, REPLY_FILE, SPACE_MARGIN_BYTES, isInOutbox, isOutboxFolder, packageFolderBase, realDisk, safeFolderPart,
  sha256File, writeSendPackage, type PackageDisk,
} from './sendPackage';

const NOW = new Date(2026, 11, 25, 15, 0).getTime();
const at = (hour: number, minute: number) => new Date(2026, 11, 25, hour, minute).toISOString();
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const MIX_BYTES = Buffer.from('RIFF....WAVEfmt new mix v5 bytes '.repeat(64));
const OLD_BYTES = Buffer.from('RIFF....WAVEfmt published v4 bytes '.repeat(64));

const analysis = (integratedLufs: number, truePeakDbtp: number): MixAnalysis => ({
  status: 'verified',
  format: { container: 'wav', encoding: 'pcm_int', bitDepth: 24, sampleRate: 44100, channels: 2, frames: 44100 * 90, durationSeconds: 90 },
  loudness: { integratedLufs, momentaryMaxLufs: integratedLufs, shortTermMaxLufs: integratedLufs, loudnessRangeLu: 0 },
  peaks: { samplePeakDbfs: truePeakDbtp, truePeakDbtp, oversampling: 4 },
  clipping: { clippedSamples: 0, clipRuns: 0 }, dcOffset: [0, 0], stereo: null, bands: null, notes: [],
});

let base: string;
let home: string;
let outside: string;
let v5: string;
let files: MixFileRow[];
let published: PublishedRender;
const MAYA: ReviewVersion[] = [{ versionId: 'pv-4', versionNumber: 4,
  notes: [{ commentId: 'c1', author: 'Maya', text: 'vocal too loud in the chorus', timestampSeconds: 72, createdAt: at(13, 30), resolved: false }] }];

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wavi-send-package-')));
  home = path.join(base, 'Glass Harbor');
  outside = path.join(base, 'Elsewhere');
  fs.mkdirSync(path.join(home, 'Bounces'), { recursive: true });
  fs.mkdirSync(outside);
  v5 = path.join(home, 'Bounces', 'Glass Harbor Mix v5.wav');
  fs.writeFileSync(v5, MIX_BYTES);
  fs.writeFileSync(path.join(home, 'bounce.wav'), OLD_BYTES);
  fs.writeFileSync(path.join(home, 'Glass Harbor.als'), 'project');
  files = [
    { id: 'bounce', file_name: 'bounce.wav', file_path: path.join(home, 'bounce.wav'), modified_at: at(12, 50), project_id: 'p1' },
    { id: 'v5', file_name: 'Glass Harbor Mix v5.wav', file_path: v5, modified_at: at(14, 10), project_id: 'p1' },
  ];
  published = { versionNumber: 4, fileName: 'bounce.wav', checksum: sha(OLD_BYTES), publishedAt: at(13, 0), filePath: path.join(home, 'bounce.wav') };
});
afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });

const listTree = (root: string): string[] => fs.existsSync(root)
  ? fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort() : [];

function executor(overrides: Record<string, unknown> = {}, notes: ReviewVersion[] = MAYA) {
  const log = createInsightLog({ now: () => NOW });
  log.record({ type: 'project_changed', projectId: 'p1', filePath: path.join(home, 'Glass Harbor.als'), timestamp: at(14, 0), missingDependencies: [] });
  let session = 'session';
  const exec = createAgentCommandExecutor({
    session: () => session, now: () => NOW,
    project: id => (id === 'p1' ? { name: 'Glass Harbor', source: path.join(home, 'Glass Harbor.als') } : null),
    versions: () => [], files: () => [], package: async () => null,
    insights: () => log.snapshot('p1'),
    reviewVersions: async () => notes,
    mixCheck: { projectFiles: () => files, libraryFiles: () => [] },
    matchIntent: async text => matchAgentIntent(text),
    noteFollowup: { published: (_projectId, versionId) => (versionId === 'pv-4' ? published : null), hash: sha256File,
      probe: async () => ({ durationSeconds: 90 }), measure: async () => { throw new Error('user priority used'); } },
    sendReadiness: { analyze: async () => analysis(-16, -2), publishedAs: () => [],
      measure: async filePath => (filePath.endsWith('bounce.wav') ? analysis(-14.2, -1.1) : analysis(-16, -2)) },
    ...overrides,
  });
  return { exec, endSession: () => { session = 'other'; } };
}

async function preview(exec: ReturnType<typeof executor>['exec'], args: Record<string, unknown> = { projectId: 'p1', author: 'Maya', version: '5' }) {
  const result = await exec('prepare_send_package', args, {});
  if (result.status !== 'preview') throw new Error(`no preview: ${JSON.stringify(result)}`);
  return result.approval;
}

describe('prepare_send_package', () => {
  it('previews exactly what it would write and writes nothing until approved', async () => {
    const { exec } = executor();
    const approval = await preview(exec);
    expect(approval.summary).toBe('Prepare Glass Harbor Mix v5.wav for Maya in Glass Harbor\u2019s project folder? Studio would create '
      + `${OUTBOX_FOLDER}/2026-12-25 Maya/ with 3 files: Glass Harbor Mix v5.wav (a copy of the newest full render, ${(MIX_BYTES.length / 1000).toFixed(0)} KB; `
      + `the original is not moved or changed), ${REPLY_FILE}, ${CHECKLIST_FILE}. Send check: Glass Harbor Mix v5.wav: 1 thing to check before you send it to Maya. Nothing is sent or uploaded.`);
    expect(approval.document).toContain(`folder | ${OUTBOX_FOLDER}/2026-12-25 Maya/`);
    expect(approval.document).toContain(`Glass Harbor Mix v5.wav | copy of the newest full render | 2 KB (${MIX_BYTES.length} bytes) | sha256 ${sha(MIX_BYTES).slice(0, 12)}`);
    expect(approval.document).toContain('Hey Maya, thanks for the note at 1:12 on v4.');
    expect(listTree(path.join(home, OUTBOX_FOLDER))).toEqual([]);
    expect(fs.existsSync(path.join(home, OUTBOX_FOLDER))).toBe(false);
  });

  it('after approval copies the render byte for byte, writes the draft and the checklist, and says nothing was sent', async () => {
    const { exec } = executor();
    const approval = await preview(exec);
    const result = await exec('prepare_send_package', { projectId: 'p1', approvalToken: approval.token }, {});
    expect(result).toMatchObject({ status: 'verified', receipt: { tool: 'prepare_send_package', collaborator: 'Maya' } });
    if (result.status !== 'verified') throw new Error('not verified');
    expect(result.receipt.summary).toMatch(/^Prepared Glass Harbor Mix v5\.wav for Maya in Wavi Outbox\. Nothing was sent\. The copy\u2019s sha256 matches the original \([a-f0-9]{12}\)\./);
    const folder = path.join(home, OUTBOX_FOLDER, '2026-12-25 Maya');
    expect(fs.readdirSync(folder).sort()).toEqual([CHECKLIST_FILE, 'Glass Harbor Mix v5.wav', REPLY_FILE].sort());
    const copy = path.join(folder, 'Glass Harbor Mix v5.wav');
    expect(result.receipt.filePath).toBe(copy);
    expect(sha(fs.readFileSync(copy))).toBe(sha(MIX_BYTES));
    expect(result.receipt.evidence).toContain(`Glass Harbor Mix v5.wav | ${MIX_BYTES.length} bytes | sha256 ${sha(MIX_BYTES)}`);
    // The original is untouched and still where it was.
    expect(fs.readFileSync(v5).equals(MIX_BYTES)).toBe(true);
    const reply = fs.readFileSync(path.join(folder, REPLY_FILE), 'utf8');
    expect(reply).toMatch(/^Hey Maya, thanks for the note at 1:12 on v4\. In Glass Harbor Mix v5, that section \(1:00 to 1:24\) measures 1\.8 LU quieter than v4\./);
    expect(reply).not.toMatch(/fixed|resolved/i);
    const checklist = fs.readFileSync(path.join(folder, CHECKLIST_FILE), 'utf8').split('\n');
    expect(checklist[0]).toMatch(/^Send checklist for Glass Harbor Mix v5\.wav \(Glass Harbor\), from Wavi Studio on Dec 25, 2026/);
    expect(checklist).toContain('Glass Harbor Mix v5.wav: 1 thing to check before you send it to Maya.');
    expect(checklist.some(line => line.startsWith('Maya\'s notes: to check. Maya: 1 open note on published v4'))).toBe(true);
    expect(checklist).toContain('Wavi prepared this folder on this computer. Nothing was sent or uploaded.');
    // The token is single use.
    expect(await exec('prepare_send_package', { projectId: 'p1', approvalToken: approval.token }, {})).toMatchObject({ status: 'expired' });
  });

  it('keeps "not checked" checklist lines as send_readiness words them', async () => {
    const { exec } = executor({ insights: () => createInsightLog({ now: () => NOW }).snapshot('p1') });
    const approval = await preview(exec);
    expect(approval.document).toContain('Missing plugins or files: not checked. Studio hasn\u2019t read a save of this project this session.');
    await exec('prepare_send_package', { projectId: 'p1', approvalToken: approval.token }, {});
    const checklist = fs.readFileSync(path.join(home, OUTBOX_FOLDER, '2026-12-25 Maya', CHECKLIST_FILE), 'utf8');
    expect(checklist).toContain('Missing plugins or files: not checked. Studio hasn\u2019t read a save of this project this session.');
    expect(checklist).not.toMatch(/looks ready to send/);
  });

  it('leaves the reply draft out without a named collaborator and names the folder "Send"', async () => {
    const { exec } = executor({}, []);
    const approval = await preview(exec, { projectId: 'p1' });
    expect(approval.summary).toContain(`${OUTBOX_FOLDER}/2026-12-25 Send/ with 2 files`);
    expect(approval.summary).not.toContain(REPLY_FILE);
    await exec('prepare_send_package', { projectId: 'p1', approvalToken: approval.token }, {});
    expect(fs.readdirSync(path.join(home, OUTBOX_FOLDER, '2026-12-25 Send')).sort()).toEqual([CHECKLIST_FILE, 'Glass Harbor Mix v5.wav'].sort());
  });

  it('says why there is no reply draft when the named collaborator has no note', async () => {
    const { exec } = executor({}, []);
    const approval = await preview(exec);
    expect(approval.summary).toMatch(/with 2 files: .*No Reply draft\.txt: Maya has no open note on Glass Harbor/);
  });

  it('leaves out a reply draft that talks about another render than the one in the folder', async () => {
    const v6 = path.join(home, 'Bounces', 'Glass Harbor Mix v6.wav');
    fs.writeFileSync(v6, Buffer.from('RIFF....WAVEfmt newer v6 bytes '.repeat(64)));
    files.push({ id: 'v6', file_name: 'Glass Harbor Mix v6.wav', file_path: v6, modified_at: at(14, 30), project_id: 'p1' });
    const { exec } = executor();
    const approval = await preview(exec);
    expect(approval.summary).toContain('with 2 files');
    expect(approval.summary).toContain('No Reply draft.txt: the reply draft Wavi could word talks about Glass Harbor Mix v6.wav, not Glass Harbor Mix v5.wav.');
  });

  it('never overwrites: a taken folder name gets (2), then (3), and what was there is untouched', async () => {
    const taken = path.join(home, OUTBOX_FOLDER, '2026-12-25 Maya');
    fs.mkdirSync(taken, { recursive: true });
    fs.writeFileSync(path.join(taken, 'Glass Harbor Mix v5.wav'), 'older package');
    const { exec } = executor();
    const first = await preview(exec);
    expect(first.summary).toContain('2026-12-25 Maya (2)/');
    // Another package lands in (2) between the preview and the approval: the write moves on to (3).
    fs.mkdirSync(path.join(home, OUTBOX_FOLDER, '2026-12-25 Maya (2)'));
    const result = await exec('prepare_send_package', { projectId: 'p1', approvalToken: first.token }, {});
    if (result.status !== 'verified') throw new Error(JSON.stringify(result));
    expect(result.receipt.summary).toContain('2026-12-25 Maya already existed, so Studio used 2026-12-25 Maya (3).');
    expect(fs.readFileSync(path.join(taken, 'Glass Harbor Mix v5.wav'), 'utf8')).toBe('older package');
    expect(fs.readdirSync(path.join(home, OUTBOX_FOLDER, '2026-12-25 Maya (2)'))).toEqual([]);
    expect(fs.readdirSync(path.join(home, OUTBOX_FOLDER, '2026-12-25 Maya (3)')).length).toBe(3);
  });

  it('refuses a Wavi Outbox that is a link, outside or back inside the project, and writes nothing', async () => {
    fs.symlinkSync(outside, path.join(home, OUTBOX_FOLDER));
    const { exec } = executor();
    expect(await exec('prepare_send_package', { projectId: 'p1', author: 'Maya' }, {})).toMatchObject({ status: 'denied', reason: expect.stringContaining('is a link') });
    fs.unlinkSync(path.join(home, OUTBOX_FOLDER));
    fs.mkdirSync(path.join(home, 'Inside'));
    fs.symlinkSync(path.join(home, 'Inside'), path.join(home, OUTBOX_FOLDER));
    expect(await exec('prepare_send_package', { projectId: 'p1', author: 'Maya' }, {})).toMatchObject({ status: 'denied' });
    expect(listTree(outside)).toEqual([]);
    expect(listTree(path.join(home, 'Inside'))).toEqual([]);
  });

  it('refuses at write time when Wavi Outbox became a link after the preview', async () => {
    const { exec } = executor();
    const approval = await preview(exec);
    fs.symlinkSync(outside, path.join(home, OUTBOX_FOLDER));
    expect(await exec('prepare_send_package', { projectId: 'p1', approvalToken: approval.token }, {})).toMatchObject({ status: 'denied', reason: expect.stringContaining('is a link') });
    expect(listTree(outside)).toEqual([]);
  });

  it('resolves a project folder reached through a symlink and writes into the real folder', async () => {
    const linked = path.join(base, 'Linked Project');
    fs.symlinkSync(home, linked);
    const { exec } = executor({ project: (id: string) => (id === 'p1' ? { name: 'Glass Harbor', source: path.join(linked, 'Glass Harbor.als') } : null) });
    const approval = await preview(exec);
    const result = await exec('prepare_send_package', { projectId: 'p1', approvalToken: approval.token }, {});
    expect(result).toMatchObject({ status: 'verified', receipt: { filePath: path.join(home, OUTBOX_FOLDER, '2026-12-25 Maya', 'Glass Harbor Mix v5.wav') } });
  });

  it('refuses a project folder it cannot resolve, a read-only one and a disk without room', async () => {
    const gone = executor({ project: (id: string) => (id === 'p1' ? { name: 'Glass Harbor', source: path.join(base, 'Missing', 'Glass Harbor.als') } : null) });
    expect(await gone.exec('prepare_send_package', { projectId: 'p1', author: 'Maya' }, {})).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('couldn\u2019t find the project folder') });
    const readOnly: PackageDisk = { ...realDisk, writable: async () => false };
    expect(await executor({ sendPackage: { disk: readOnly } }).exec('prepare_send_package', { projectId: 'p1', author: 'Maya' }, {}))
      .toMatchObject({ status: 'denied', reason: expect.stringContaining('read-only') });
    const full: PackageDisk = { ...realDisk, freeBytes: async () => MIX_BYTES.length + SPACE_MARGIN_BYTES - 1 };
    expect(await executor({ sendPackage: { disk: full } }).exec('prepare_send_package', { projectId: 'p1', author: 'Maya' }, {}))
      .toMatchObject({ status: 'unavailable', reason: expect.stringContaining('Not enough free space') });
    const unknown: PackageDisk = { ...realDisk, freeBytes: async () => null };
    expect(await executor({ sendPackage: { disk: unknown } }).exec('prepare_send_package', { projectId: 'p1', author: 'Maya' }, {}))
      .toMatchObject({ status: 'unavailable' });
    expect(fs.existsSync(path.join(home, OUTBOX_FOLDER))).toBe(false);
  });

  it('refuses when the disk fills up between the preview and the approval', async () => {
    let free: number | null = 10 * 1024 ** 3;
    const disk: PackageDisk = { ...realDisk, freeBytes: async () => free };
    const { exec } = executor({ sendPackage: { disk } });
    const approval = await preview(exec);
    free = 1024;
    expect(await exec('prepare_send_package', { projectId: 'p1', approvalToken: approval.token }, {})).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('Not enough free space') });
    expect(fs.existsSync(path.join(home, OUTBOX_FOLDER))).toBe(false);
  });

  it('refuses a render that changed after the preview, before creating anything', async () => {
    const { exec } = executor();
    const approval = await preview(exec);
    fs.writeFileSync(v5, Buffer.concat([MIX_BYTES, Buffer.from('more')]));
    expect(await exec('prepare_send_package', { projectId: 'p1', approvalToken: approval.token }, {})).toMatchObject({ status: 'denied', reason: expect.stringContaining('changed') });
    expect(fs.existsSync(path.join(home, OUTBOX_FOLDER))).toBe(false);
  });

  it('never sends a phone a token or writes for it', async () => {
    const { exec } = executor();
    expect(await exec('prepare_send_package', { projectId: 'p1', author: 'Maya' }, { remote: true })).toMatchObject({ status: 'denied' });
    expect(await exec('prepare_send_package', { projectId: 'p1', approvalToken: 'anything' }, { remote: true })).toMatchObject({ status: 'denied' });
    expect(fs.existsSync(path.join(home, OUTBOX_FOLDER))).toBe(false);
  });

  it('refuses a token from another tool or session', async () => {
    const { exec, endSession } = executor();
    const approval = await preview(exec);
    expect(await exec('write_session_report', { projectId: 'p1', approvalToken: approval.token }, {})).toMatchObject({ status: 'denied' });
    const again = await preview(exec);
    endSession();
    expect(await exec('prepare_send_package', { projectId: 'p1', approvalToken: again.token }, {})).toMatchObject({ status: 'denied' });
    expect(fs.existsSync(path.join(home, OUTBOX_FOLDER))).toBe(false);
  });

  it('is unavailable without its dependencies', async () => {
    const exec = createAgentCommandExecutor({ session: () => 'session', project: () => ({ name: 'Glass Harbor', source: 'x' }), versions: () => [], files: () => [], package: async () => null });
    expect(await exec('prepare_send_package', { projectId: 'p1' }, {})).toEqual({ status: 'unavailable', reason: 'Send packages are unavailable.' });
  });
});

describe('writeSendPackage', () => {
  const approvedFor = (extra: Partial<Parameters<typeof writeSendPackage>[1]> = {}) => ({
    folderBase: '2026-12-25 Maya',
    render: { filePath: v5, fileName: 'Glass Harbor Mix v5.wav', size: MIX_BYTES.length, sha256: sha(MIX_BYTES) },
    texts: [{ fileName: CHECKLIST_FILE, content: 'checklist\n', sha256: sha('checklist\n') }],
    ...extra,
  });

  it('reports a copy that does not match and deletes nothing', async () => {
    const hash = async (filePath: string) => (filePath.includes(OUTBOX_FOLDER) ? 'f'.repeat(64) : sha256File(filePath));
    const result = await writeSendPackage(home, approvedFor(), { hash });
    expect(result).toMatchObject({ status: 'failed', reason: expect.stringContaining('doesn\u2019t match the original') });
    expect(fs.existsSync(path.join(home, OUTBOX_FOLDER, '2026-12-25 Maya', 'Glass Harbor Mix v5.wav'))).toBe(true);
  });

  it('refuses names that would leave the folder and text files it was not asked to write', async () => {
    expect(await writeSendPackage(home, approvedFor({ folderBase: '../escape' }))).toMatchObject({ status: 'denied' });
    expect(await writeSendPackage(home, approvedFor({ render: { filePath: v5, fileName: '../x.wav', size: 1, sha256: sha(MIX_BYTES) } }))).toMatchObject({ status: 'denied' });
    expect(await writeSendPackage(home, approvedFor({ texts: [{ fileName: '../evil.txt', content: 'x', sha256: sha('x') }] }))).toMatchObject({ status: 'denied' });
    expect(await writeSendPackage(home, approvedFor({ texts: [{ fileName: CHECKLIST_FILE, content: 'changed', sha256: sha('checklist\n') }] }))).toMatchObject({ status: 'denied' });
    expect(fs.existsSync(path.join(home, OUTBOX_FOLDER))).toBe(false);
    expect(listTree(base).filter(entry => entry.includes('escape') || entry.includes('evil'))).toEqual([]);
  });

  it('refuses a file named Wavi Outbox', async () => {
    fs.writeFileSync(path.join(home, OUTBOX_FOLDER), 'not a folder');
    expect(await writeSendPackage(home, approvedFor())).toMatchObject({ status: 'denied', reason: expect.stringContaining('is a file') });
  });
});

describe('names', () => {
  it('builds a safe folder name from the collaborator', () => {
    expect(packageFolderBase(new Date(NOW), 'Maya')).toBe('2026-12-25 Maya');
    expect(packageFolderBase(new Date(NOW))).toBe('2026-12-25 Send');
    expect(packageFolderBase(new Date(NOW), '../..')).toBe('2026-12-25 Send');
    expect(safeFolderPart('Maya/Chen: "x"')).toBe('MayaChen x');
    expect(safeFolderPart('.hidden')).toBe('hidden');
  });

  it('drops invisible, bidi and look-alike characters, never leaves a lone surrogate, and counts by code point', () => {
    expect(safeFolderPart('Maya\u00ad')).toBe('Maya');
    expect(safeFolderPart('\u180eMaya')).toBe('Maya');
    expect(safeFolderPart('Maya\u2215Chen')).toBe('MayaChen');
    expect(safeFolderPart('Maya\u202eabc')).toBe('Mayaabc');
    expect(safeFolderPart('Ma\u200dya\ufeff')).toBe('Maya');
    expect(safeFolderPart('Ma\ud800ya')).toBe('Maya');
    expect(safeFolderPart('Ma\u0301ya')).toBe('M\u00e1ya');
    expect(safeFolderPart('\uff0e\uff0e\uff0fx')).toBe('x');
    const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    const cut = safeFolderPart(`${'A'.repeat(63)}\u{1F600}tail`);
    expect(cut).toBe(`${'A'.repeat(63)}\u{1F600}`);
    expect(lone.test(cut)).toBe(false);
    expect(Array.from(safeFolderPart('x'.repeat(200))).length).toBe(64);
    // A folder name is at most 255 bytes: 64 four-byte emoji would not fit beside the date.
    expect(Buffer.byteLength(packageFolderBase(new Date(NOW), '\u{1F600}'.repeat(70)) + ' (99)', 'utf8')).toBeLessThanOrEqual(255);
    expect(safeFolderPart('CON')).toBe('CON_');
    expect(safeFolderPart('lpt1.txt')).toBe('lpt1.txt_');
    expect(safeFolderPart('Connor')).toBe('Connor');
  });

  it('refuses an approved folder name the folder builder would not have made', async () => {
    for (const folderBase of ['2026-12-25 ..', '2026-12-25 .', '2026-12-25 Ma\u0000ya', '2026-12-25 Maya ', '2026-12-25 a/b', '2026-12-25 Ma\u202eya']) {
      expect(await writeSendPackage(home, {
        folderBase, render: { filePath: v5, fileName: 'Glass Harbor Mix v5.wav', size: MIX_BYTES.length, sha256: sha(MIX_BYTES) }, texts: [],
      })).toMatchObject({ status: 'denied', reason: 'The approved folder name is not allowed.' });
    }
    expect(fs.existsSync(path.join(home, OUTBOX_FOLDER))).toBe(false);
  });

  it('treats only the Wavi Outbox directly inside a project folder as the outbox', () => {
    const outbox = path.join(home, OUTBOX_FOLDER);
    expect(isOutboxFolder(outbox)).toBe(true);
    expect(isInOutbox(outbox)).toBe(true);
    expect(isInOutbox(path.join(outbox, '2026-12-25 Maya'))).toBe(true);
    expect(isInOutbox(path.join(outbox, '2026-12-25 Maya', 'Glass Harbor Mix v5.wav'))).toBe(true);
    expect(isInOutbox(path.join(home, 'wavi outbox', '2026-12-25 Maya', 'x.wav'))).toBe(true);
    expect(isInOutbox(path.join(home, 'Bounces', 'Glass Harbor Mix v5.wav'))).toBe(false);
    expect(isInOutbox(path.join(home, 'Wavi Outboxes', 'x.wav'))).toBe(false);
    // A relative path has no project to check.
    expect(isInOutbox(`${OUTBOX_FOLDER}/2026-12-25 Maya/Mix.wav`)).toBe(false);
    // A user's own folder called Wavi Outbox, with no project file beside it, is an ordinary folder.
    expect(isInOutbox(path.join(outside, OUTBOX_FOLDER, 'Stuff', 'mix.wav'))).toBe(false);
    // A watched root that happens to sit under a folder with that name is not hidden.
    const deep = path.join(home, OUTBOX_FOLDER, 'Archive', 'Old Project', 'Bounces', 'mix.wav');
    expect(isInOutbox(deep)).toBe(false);
  });
});

describe('send package safety follow-ups', () => {
  it('reports no collaborator for a typed name nobody has notes under, so a pronoun cannot bind to it', async () => {
    const { exec } = executor({}, MAYA);
    const approval = await preview(exec, { projectId: 'p1', author: 'Bob', version: '5' });
    expect(approval.summary).toContain(`${OUTBOX_FOLDER}/2026-12-25 Bob/`);
    expect(approval.summary).not.toMatch(/ready to send to Bob/);
    const result = await exec('prepare_send_package', { projectId: 'p1', approvalToken: approval.token }, {});
    if (result.status !== 'verified') throw new Error(JSON.stringify(result));
    expect(result.receipt.collaborator).toBeUndefined();
    expect('collaborator' in result.receipt).toBe(false);
    // The words keep who it is for, as the preview said; only the collaborator field is withheld.
    expect(result.receipt.summary).toMatch(/^Prepared Glass Harbor Mix v5\.wav for Bob in Wavi Outbox\./);
    // The checklist written to disk inherits the send check: Maya's open note, no "ready".
    const checklist = fs.readFileSync(path.join(home, OUTBOX_FOLDER, '2026-12-25 Bob', CHECKLIST_FILE), 'utf8');
    expect(checklist).toContain('Collaborator notes: to check. Wavi found no notes from Bob on Glass Harbor; open notes to check on published v4: Maya.');
    expect(checklist).not.toMatch(/looks ready/);
  });

  it('refuses when Wavi Outbox is swapped for a link after it was checked, before the package folder is made', async () => {
    const outbox = path.join(home, OUTBOX_FOLDER);
    fs.mkdirSync(outbox);
    let swapped = false;
    const disk: PackageDisk = { ...realDisk, freeBytes: async folder => {
      if (!swapped && folder === outbox) { swapped = true; fs.renameSync(outbox, path.join(home, 'Moved Outbox')); fs.symlinkSync(outside, outbox); }
      return 10 * 1024 ** 3;
    } };
    const result = await writeSendPackage(home, {
      folderBase: '2026-12-25 Maya', render: { filePath: v5, fileName: 'Glass Harbor Mix v5.wav', size: MIX_BYTES.length, sha256: sha(MIX_BYTES) }, texts: [],
    }, { disk });
    expect(swapped).toBe(true);
    expect(result).toMatchObject({ status: 'denied', reason: expect.stringContaining('changed while Studio was preparing') });
    expect(listTree(outside)).toEqual([]);
  });

  it('stops writing when the package folder is swapped for a link part way, and writes nothing outside', async () => {
    const folder = path.join(home, OUTBOX_FOLDER, '2026-12-25 Maya');
    let calls = 0;
    // The second hash is of the copy, after it landed: swap the folder for a link to somewhere else then.
    const hash = async (filePath: string) => {
      const sum = await sha256File(filePath);
      if (++calls === 2) { fs.renameSync(folder, path.join(home, 'Moved')); fs.symlinkSync(outside, folder); }
      return sum;
    };
    const result = await writeSendPackage(home, {
      folderBase: '2026-12-25 Maya', render: { filePath: v5, fileName: 'Glass Harbor Mix v5.wav', size: MIX_BYTES.length, sha256: sha(MIX_BYTES) },
      texts: [{ fileName: CHECKLIST_FILE, content: 'checklist\n', sha256: sha('checklist\n') }],
    }, { hash });
    expect(result).toMatchObject({ status: 'failed', reason: expect.stringContaining('changed while Studio was writing it') });
    expect(listTree(outside)).toEqual([]);
    expect(fs.readdirSync(path.join(home, 'Moved'))).toEqual(['Glass Harbor Mix v5.wav']);
  });
});

// Slice 25: the companion can stop waiting on a preview. Studio still answers into a closed connection, so the token it
// reserved reaches nobody. It must not stay usable forever or get in the way of the next preview.
describe('a send package preview the companion stopped waiting for', () => {
  it('leaves a token nobody holds that expires at two minutes, and the next preview and approval work', async () => {
    let clock = NOW;
    const { exec } = executor({ now: () => clock });
    const abandoned = await preview(exec);
    clock += 10_000;
    const next = await preview(exec);
    expect(next.token).not.toBe(abandoned.token);
    const written = await exec('prepare_send_package', { projectId: 'p1', approvalToken: next.token }, {});
    expect(written).toMatchObject({ status: 'verified' });
    expect(fs.readdirSync(path.join(home, OUTBOX_FOLDER))).toEqual(['2026-12-25 Maya']);
    // The abandoned token was never delivered; it still expires on the usual two-minute clock and writes nothing.
    clock = NOW + 120_000;
    expect(await exec('prepare_send_package', { projectId: 'p1', approvalToken: abandoned.token }, {})).toMatchObject({ status: 'expired' });
    expect(fs.readdirSync(path.join(home, OUTBOX_FOLDER))).toEqual(['2026-12-25 Maya']);
  });

  it('does not let abandoned previews pile up: expired ones are dropped before a new token is reserved', async () => {
    let clock = NOW;
    const { exec } = executor({ now: () => clock });
    for (let count = 0; count < 32; count++) await preview(exec);
    // 32 unexpired tokens is the cap, so a 33rd preview inside the two minutes is refused rather than growing the map.
    expect(await exec('prepare_send_package', { projectId: 'p1', author: 'Maya', version: '5' }, {}))
      .toMatchObject({ status: 'unavailable', reason: 'Too many pending approvals. Wait for an approval to expire.' });
    clock += 120_001;
    const fresh = await preview(exec);
    expect(await exec('prepare_send_package', { projectId: 'p1', approvalToken: fresh.token }, {})).toMatchObject({ status: 'verified' });
  });
});
