import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createAgentCommandExecutor, type AgentCommandResult } from '../agentCommands';
import { analyzeMixFile } from '../mixCheck/analysis';
import { checkMix, type MixFileRow } from '../mixCheck/mixCheck';
import { compareMixVersions } from '../mixCheck/mixVersions';
import { wav } from '../mixCheck/__tests__/wavFixture';
import { missingDependencies } from '../projectIntelligence/intelligence';
import type { ProjectManifest } from '../projectManifest/manifest';
import { reviewTakes } from '../takeReview/takeReview';
import { createWorkflowRunner, type WorkflowResult, type WorkflowRun } from '../workflows/workflows';
import { NOTES_FOLDER, planReportTarget, reportFileName, writeReportFile } from './reportFile';
import {
  buildSessionReport, facts, MAX_LISTED_VERSIONS, MAX_REPORT_LINES, plain, renderReport, resolveWindow,
  type ReportVersion, type SessionReportDeps,
} from './sessionReport';

const root = mkdtempSync(join(tmpdir(), 'wavi-session-report-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const NOW = Date.parse('2026-12-24T15:00:00Z');
const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

/** A 3 second sine at a level, so renders and takes measure differently and deterministically. */
const tone = (amplitude: number, channels = 2, seconds = 3, frequency = 440) =>
  wav({ channels, seconds, signal: (_channel, frame) => amplitude * Math.sin(2 * Math.PI * frequency * frame / 48_000) });

function projectFolder(name: string) {
  const folder = join(root, name);
  mkdirSync(join(folder, 'Bounces'), { recursive: true });
  mkdirSync(join(folder, 'Recordings'), { recursive: true });
  return folder;
}

function indexed(folder: string, relative: string, audio: Buffer | null, modified: string, projectId = 'glass'): MixFileRow {
  const filePath = join(folder, relative);
  if (audio) writeFileSync(filePath, audio);
  return { id: `id-${relative}`, file_path: filePath, file_name: relative.split('/').pop()!, role: null, local_status: 'present', modified_at: modified, project_id: projectId };
}

const glass = projectFolder('Glass Harbor');
const rows: MixFileRow[] = [
  indexed(glass, 'Bounces/Glass Harbor Mix v1.wav', tone(0.3), '2026-12-24T10:00:00Z'),
  indexed(glass, 'Bounces/Glass Harbor Mix v2.wav', tone(0.6), '2026-12-24T12:00:00Z'),
  indexed(glass, 'Recordings/Lead Vox take 1.wav', tone(0.5, 1), '2026-12-24T11:00:00Z'),
  indexed(glass, 'Recordings/Lead Vox take 2.wav', tone(0.05, 1), '2026-12-24T11:20:00Z'),
  indexed(glass, 'Recordings/Lead Vox take 3.wav', tone(0.5, 1, 1), '2026-12-24T11:40:00Z'),
  // Days earlier: outside the last session and outside "today".
  indexed(glass, 'Recordings/Old Vox take 1.wav', tone(0.5, 1), '2026-12-20T11:00:00Z'),
  // Another project's row is never read, whatever it claims.
  indexed(glass, 'Recordings/Secret take 1.wav', tone(0.5, 1), '2026-12-24T11:30:00Z', 'elsewhere'),
];

const versions: ReportVersion[] = [
  { id: 'b2', label: 'Glass Harbor Mix v2', created_at: '2026-12-24T12:05:00Z', file_size: 1_234_567, version_type: 'bounce', confirmed: 1 },
  { id: 'v3', label: 'v3', created_at: '2026-12-24T09:30:00Z', file_size: 52_000, version_type: 'project', confirmed: 1 },
  { id: 'pending', label: 'unconfirmed', created_at: '2026-12-24T09:40:00Z', file_size: 1, version_type: 'bounce', confirmed: 0 },
  { id: 'v2', label: 'v2', created_at: '2026-12-20T09:30:00Z', file_size: 51_000, version_type: 'project', confirmed: 1 },
];

const manifest = {
  schema: 'wavi.project-manifest/1', generatedAt: '2026-12-24T14:00:00Z', projectName: 'Glass Harbor',
  daw: { status: 'observed', value: { id: 'ableton', displayName: 'Ableton Live' }, source: 'Studio index' },
  tempoBpm: { status: 'observed', value: 92, source: 'Live Set' },
  key: { status: 'unavailable', reason: 'Not stored.' },
  tracks: { status: 'unavailable', reason: 'Not read.' },
  plugins: { status: 'observed', source: 'Live Set', value: [
    { name: 'Serum', format: 'vst3', tracks: ['Bass'], installation: { state: 'missing' } },
    { name: 'Pro-Q 3', format: 'vst3', tracks: ['Lead Vox'], installation: { state: 'installed' } },
  ] },
  missingResources: [
    { kind: 'plugin', name: 'Serum', detail: 'No installed bundle matches.', certainty: 'inferred' },
    { kind: 'audio-reference', name: 'Vox Chop.wav', detail: 'Not on disk.', certainty: 'observed' },
  ],
  indexedAssets: { stems: [], mixes: [], midi: [], other: [] },
} as unknown as ProjectManifest;

function reportDeps(overrides: Partial<SessionReportDeps> = {}): SessionReportDeps {
  return { projectFiles: () => rows, versionHistory: () => versions, manifest: async () => manifest, analyze: analyzeMixFile, now: () => NOW, ...overrides };
}

const project = { id: 'glass', name: 'Glass Harbor' };
const sectionOf = (markdown: string, heading: string) => {
  const lines = markdown.split('\n');
  const start = lines.indexOf(`## ${heading}`);
  if (start === -1) return null;
  const end = lines.findIndex((line, index) => index > start && line === '');
  return lines.slice(start + 1, end === -1 ? undefined : end);
};

describe('assembly', () => {
  it('builds every section from Studio data when everything is there', async () => {
    const report = await buildSessionReport(reportDeps(), project, {});
    if ('status' in report) throw new Error(report.reason);
    const md = report.markdown;
    expect(md.startsWith('# Session notes: Glass Harbor\n')).toBe(true);
    expect(report.sections).toEqual(['Project', 'Versions and bounces', 'Latest mix check', 'Compared with the previous render', 'Takes', 'Missing plugins and files']);
    expect(sectionOf(md, 'Project')).toEqual(expect.arrayContaining(['- Project: Glass Harbor', '- DAW: Ableton Live', '- Tempo: 92 BPM (read from the project file)']));
    expect(sectionOf(md, 'Project')!.some(line => line.startsWith('- Key'))).toBe(false);
    const made = sectionOf(md, 'Versions and bounces')!;
    expect(made).toHaveLength(4);
    expect(made[0]).toMatch(/^- Glass Harbor Mix v2 \(synced bounce\), saved .*, 1\.2 MB$/);
    expect(made[1]).toMatch(/^- v3 \(project version\), saved .*, 51 KB$/);
    expect(made.slice(2).map(line => line.split(' (')[0])).toEqual(['- Glass Harbor Mix v2.wav', '- Glass Harbor Mix v1.wav']);
    expect(md).not.toContain('unconfirmed');
    expect(sectionOf(md, 'Missing plugins and files')).toEqual([
      '- Likely missing plugins: Serum.', '- No installed plug-in bundle matches their names.', '- Missing files: Vox Chop.wav.',
    ]);
    expect(md).not.toContain('Secret take');
    expect(md).not.toContain('Old Vox');
    expect(md.trimEnd().split('\n').slice(-2)).toEqual(['## How this was made',
      `Generated by Wavi from Studio’s index and local measurements on ${new Date(NOW).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })}. Nothing was uploaded.`]);
  });

  it('copies every measured value from the tools themselves and invents none', async () => {
    const report = await buildSessionReport(reportDeps(), project, {});
    if ('status' in report) throw new Error(report.reason);
    const toolDeps = { projectFiles: () => rows, libraryFiles: () => [], analyze: analyzeMixFile };
    const mix = await checkMix(toolDeps, project, {});
    const compared = await compareMixVersions(toolDeps, project, {});
    const takes = await reviewTakes({ ...toolDeps, now: () => NOW }, project, { since: '2026-12-24T09:30:00.000Z' });
    if ('status' in mix || 'status' in compared || 'status' in takes) throw new Error('fixture did not measure');
    expect(sectionOf(report.markdown, 'Latest mix check')).toEqual(facts(mix.summary));
    expect(sectionOf(report.markdown, 'Compared with the previous render')).toEqual(facts(compared.summary));
    expect(sectionOf(report.markdown, 'Takes')).toEqual(facts(takes.summary, 14));
    const missing = missingDependencies(manifest);
    if (missing.status !== 'verified') throw new Error('fixture');
    // Every number in the report body is in a tool's own output, a file name, a version or the window.
    const sources = [mix.summary, compared.summary, takes.summary, missing.summary, ...rows.map(row => row.file_name),
      ...versions.map(version => `${version.label} ${version.created_at}`), '1.2 MB 51 KB 92 BPM', report.window].join(' ');
    const body = report.markdown.split('## How this was made')[0].split('\n').filter(line => line.startsWith('- ') && !/saved|modified/.test(line));
    for (const line of body) {
      for (const number of line.match(/-?\d+(?:\.\d+)?/g) ?? []) expect(sources, `${number} in “${line}”`).toContain(number);
    }
  });

  it('leaves out or empties sections with no data instead of guessing', async () => {
    const report = await buildSessionReport({ projectFiles: () => [], now: () => NOW }, project, {});
    if ('status' in report) throw new Error(report.reason);
    expect(report.sections).toEqual(['Project', 'Versions and bounces', 'Missing plugins and files']);
    expect(sectionOf(report.markdown, 'Project')).toEqual(['- Project: Glass Harbor', '- DAW: not detected', '- Window: last session (no dated activity found)']);
    expect(sectionOf(report.markdown, 'Versions and bounces')).toEqual(['- None found in this window.']);
    expect(sectionOf(report.markdown, 'Missing plugins and files')).toEqual(['- Not checked: Project inspection is unavailable.']);
    expect(report.markdown).not.toMatch(/LUFS|dBTP|take/i);
  });

  it('says why a section could not be measured, and keeps a project with one render out of the comparison', async () => {
    const one = rows.filter(row => !row.file_name.includes('Mix v2'));
    const report = await buildSessionReport(reportDeps({
      projectFiles: () => one.map(row => row.file_name === 'Glass Harbor Mix v1.wav' ? { ...row, local_status: 'missing' } : row),
      manifest: async () => ({ status: 'unavailable', reason: 'The project file could not be read.' }),
    }), project, {});
    if ('status' in report) throw new Error(report.reason);
    expect(report.sections).not.toContain('Latest mix check');
    expect(report.sections).not.toContain('Compared with the previous render');
    expect(sectionOf(report.markdown, 'Project')).toContain('- DAW: not detected');
    expect(sectionOf(report.markdown, 'Missing plugins and files')).toEqual(['- Not checked: The project file could not be read.']);
  });

  it('passes inferred wording through as the source tool marks it', async () => {
    const report = await buildSessionReport(reportDeps({ manifest: async () => ({ ...manifest,
      daw: { status: 'inferred', value: { id: 'ableton', displayName: 'Ableton Live' }, source: 'extension', rule: '.als' } } as unknown as ProjectManifest) }), project, {});
    if ('status' in report) throw new Error(report.reason);
    expect(report.markdown).toContain('- DAW: Ableton Live (inferred)');
    expect(report.markdown).toContain('- Likely missing plugins: Serum.');
  });

  it('keeps the tool’s closing honesty line when a summary is cut', () => {
    const lines = facts('One. Two. Three. Four. Wavi does not judge.', 3);
    expect(lines).toEqual(['- One.', '- Two.', '- 2 more lines not shown; ask Wavi in Studio for the full receipt.', '- Wavi does not judge.']);
  });

  it('keeps file names from breaking the Markdown', () => {
    expect(plain('# Fake heading\nsecond line')).toBe('Fake heading second line');
    expect(plain('-14.0 LUFS integrated')).toBe('-14.0 LUFS integrated');
    expect(plain('- bullet')).toBe('bullet');
  });
});

describe('the since window', () => {
  it('defaults to the last session: activity chained with gaps of 2 hours or less', () => {
    const at = (iso: string) => Date.parse(iso);
    const window = resolveWindow(undefined, NOW, [at('2026-12-24T12:00:00Z'), at('2026-12-24T10:30:00Z'), at('2026-12-24T07:00:00Z')]);
    expect(window).toMatchObject({ cutoff: at('2026-12-24T10:30:00Z') });
    expect(resolveWindow('last session', NOW, [at('2026-12-24T12:00:00Z')])).toMatchObject({ cutoff: at('2026-12-24T12:00:00Z') });
  });

  it('reads today and yesterday as local days, and refuses a future or unreadable date', () => {
    const midnight = new Date(NOW); midnight.setHours(0, 0, 0, 0);
    expect(resolveWindow('today', NOW, [])).toMatchObject({ cutoff: midnight.getTime() });
    const before = new Date(midnight); before.setDate(before.getDate() - 1);
    expect(resolveWindow('yesterday', NOW, [])).toMatchObject({ cutoff: before.getTime() });
    expect(resolveWindow('2030-01-01T00:00:00Z', NOW, [])).toMatchObject({ status: 'denied' });
    expect(resolveWindow('whenever', NOW, [])).toMatchObject({ status: 'denied' });
  });

  it('filters versions, renders and takes by the window', async () => {
    const late = await buildSessionReport(reportDeps(), project, { since: '2026-12-24T11:30:00Z' });
    if ('status' in late) throw new Error(late.reason);
    const made = sectionOf(late.markdown, 'Versions and bounces')!;
    expect(made.map(line => line.split(' (')[0])).toEqual(['- Glass Harbor Mix v2', '- Glass Harbor Mix v2.wav']);
    expect(sectionOf(late.markdown, 'Takes')!.join(' ')).toContain('Measured 1 take');
    const wide = await buildSessionReport(reportDeps(), project, { since: '2026-12-19T00:00:00Z' });
    if ('status' in wide) throw new Error(wide.reason);
    expect(sectionOf(wide.markdown, 'Versions and bounces')!.map(line => line.split(' (')[0])).toContain('- v2');
    expect(sectionOf(wide.markdown, 'Takes')!.join(' ')).toContain('Old Vox');
  });

  it('omits the take section when no take falls in the window', async () => {
    const report = await buildSessionReport(reportDeps(), project, { since: '2026-12-24T11:50:00Z' });
    if ('status' in report) throw new Error(report.reason);
    expect(report.sections).not.toContain('Takes');
  });

  it('refuses a future since', async () => {
    expect(await buildSessionReport(reportDeps(), project, { since: '2027-01-01T00:00:00Z' })).toMatchObject({ status: 'denied' });
  });
});

describe('the size cap', () => {
  it('lists at most 20 versions and counts the rest', async () => {
    const many = Array.from({ length: 45 }, (_, n): ReportVersion => ({
      id: `v${n}`, label: `v${n}`, created_at: new Date(NOW - (n + 1) * 60_000).toISOString(), file_size: 1000, version_type: 'project', confirmed: 1 }));
    const report = await buildSessionReport({ projectFiles: () => [], versionHistory: () => many, now: () => NOW }, project, {});
    if ('status' in report) throw new Error(report.reason);
    const made = sectionOf(report.markdown, 'Versions and bounces')!;
    expect(made).toHaveLength(MAX_LISTED_VERSIONS + 1);
    expect(made.at(-1)).toBe(`- ${45 - MAX_LISTED_VERSIONS} more not listed.`);
  });

  it('cuts the document at 200 lines and keeps the footer', () => {
    const huge = Array.from({ length: 150 }, (_, n) => `- fact ${n}`);
    const report = renderReport('Glass Harbor', [{ heading: '## One', lines: huge }, { heading: '## Two', lines: huge }], NOW);
    const lines = report.markdown.trimEnd().split('\n');
    expect(lines.length).toBeLessThanOrEqual(MAX_REPORT_LINES);
    expect(report.truncated).toBe(true);
    expect(report.sections).toEqual(['One', 'Two']);
    expect(lines).toContain(`- Report cut at ${MAX_REPORT_LINES} lines. Ask for a shorter window for the rest.`);
    expect(lines.at(-1)).toMatch(/^Generated by Wavi from Studio’s index and local measurements on .*\. Nothing was uploaded\.$/);
    const small = renderReport('Glass Harbor', [{ heading: '## One', lines: ['- a'] }], NOW);
    expect(small.truncated).toBe(false);
  });
});

// ── Preview, approval and the write ───────────────────────────────────────

function executor(folder: string, session = { current: 'session-a' as string | null }) {
  const command = createAgentCommandExecutor({
    session: () => session.current,
    project: id => (id === 'glass' ? { name: 'Glass Harbor', source: join(folder, 'Glass Harbor.als') }
      : id === 'night' ? { name: 'Night Drive', source: join(root, 'Night Drive', 'Night Drive.als') } : null),
    versions: () => [], files: () => [], package: async () => null,
    versionHistory: () => versions,
    manifest: async () => manifest,
    mixCheck: { projectFiles: () => rows, libraryFiles: () => [], analyze: analyzeMixFile },
    now: () => NOW,
  });
  return { command, session };
}

const previewOf = (result: AgentCommandResult) => {
  if (result.status !== 'preview') throw new Error(`expected a preview, got ${JSON.stringify(result)}`);
  return result.approval;
};

describe('preview_session_report and write_session_report', () => {
  it('previews without writing, then writes exactly the approved Markdown with a verified hash', async () => {
    const folder = projectFolder('Approve Once');
    const { command } = executor(folder);
    const approval = previewOf(await command('preview_session_report', { projectId: 'glass' }));
    const notes = join(realpathSync(folder), NOTES_FOLDER);
    expect(existsSync(notes)).toBe(false);
    expect(approval.confirmTool).toBe('write_session_report');
    expect(approval.filePath).toBe(join(notes, reportFileName(new Date(NOW))));
    expect(approval.summary).toMatch(/^Write session notes for Glass Harbor to Wavi Notes\/Session \d{4}-\d{2}-\d{2} \d{4}\.md in the project folder\? /);
    expect(approval.summary).toContain('Nothing is uploaded or shared.');
    expect(approval.document).toContain('# Session notes: Glass Harbor');

    const done = await command('write_session_report', { projectId: 'glass', approvalToken: approval.token });
    if (done.status !== 'verified') throw new Error(JSON.stringify(done));
    expect(done.receipt.filePath).toBe(approval.filePath);
    const onDisk = readFileSync(done.receipt.filePath!);
    expect(onDisk.toString('utf8')).toBe(approval.document);
    expect(done.receipt.evidence).toEqual([reportFileName(new Date(NOW)), `sha256:${sha(onDisk)}`]);
    expect(done.receipt.summary).toContain(`sha256 ${sha(onDisk).slice(0, 12)}`);
    expect(done.receipt.summary).toContain('Nothing was uploaded or shared.');
  });

  it('accepts a token once, only in the same session and project, and never a forged one', async () => {
    const folder = projectFolder('Single Use');
    const { command, session } = executor(folder);
    const first = previewOf(await command('preview_session_report', { projectId: 'glass' }));
    expect(await command('write_session_report', { projectId: 'glass', approvalToken: first.token })).toMatchObject({ status: 'verified' });
    expect(await command('write_session_report', { projectId: 'glass', approvalToken: first.token })).toMatchObject({ status: 'expired' });
    expect(await command('write_session_report', { projectId: 'glass', approvalToken: 'forged-token' })).toMatchObject({ status: 'expired' });

    const other = previewOf(await command('preview_session_report', { projectId: 'glass' }));
    mkdirSync(join(root, 'Night Drive'), { recursive: true });
    expect(await command('write_session_report', { projectId: 'night', approvalToken: other.token })).toMatchObject({ status: 'denied' });

    const bound = previewOf(await command('preview_session_report', { projectId: 'glass' }));
    session.current = 'session-b';
    expect(await command('write_session_report', { projectId: 'glass', approvalToken: bound.token })).toMatchObject({ status: 'denied' });
    session.current = null;
    expect(await command('write_session_report', { projectId: 'glass', approvalToken: bound.token })).toMatchObject({ status: 'denied' });
    // A preview token is for write_session_report only; the preview tool itself does not take one.
    session.current = 'session-a';
    const again = previewOf(await command('preview_session_report', { projectId: 'glass' }));
    expect(await command('export_plugin_recipe', { projectId: 'glass', approvalToken: again.token })).toMatchObject({ status: 'unavailable' });
    expect(readdirSync(join(realpathSync(folder), NOTES_FOLDER))).toHaveLength(1);
  });

  it('never makes a token for a phone, and answers it with the report lines', async () => {
    const folder = projectFolder('Remote Read');
    const { command } = executor(folder);
    const result = await command('preview_session_report', { projectId: 'glass' }, { remote: true });
    if (result.status !== 'verified') throw new Error(JSON.stringify(result));
    expect(result.receipt.summary).toContain('Nothing was written');
    expect(result.receipt.evidence[0]).toBe('# Session notes: Glass Harbor');
    expect(JSON.stringify(result)).not.toMatch(/token/i);
    expect(existsSync(join(folder, NOTES_FOLDER))).toBe(false);
  });

  it('adds a suffix instead of overwriting, at preview and at write', async () => {
    const folder = projectFolder('No Overwrite');
    const notes = join(realpathSync(folder), NOTES_FOLDER);
    mkdirSync(notes);
    const base = reportFileName(new Date(NOW));
    writeFileSync(join(notes, base), 'mine');
    const { command } = executor(folder);
    const approval = previewOf(await command('preview_session_report', { projectId: 'glass' }));
    expect(approval.filePath).toBe(join(notes, reportFileName(new Date(NOW), 2)));
    // The planned name is taken between preview and approval: the write moves on, never over it.
    writeFileSync(join(notes, reportFileName(new Date(NOW), 2)), 'also mine');
    const done = await command('write_session_report', { projectId: 'glass', approvalToken: approval.token });
    if (done.status !== 'verified') throw new Error(JSON.stringify(done));
    expect(done.receipt.filePath).toBe(join(notes, reportFileName(new Date(NOW), 3)));
    expect(done.receipt.summary).toContain('already existed, so Studio used a new name');
    expect(readFileSync(join(notes, base), 'utf8')).toBe('mine');
    expect(readFileSync(join(notes, reportFileName(new Date(NOW), 2)), 'utf8')).toBe('also mine');
  });

  it('keeps the target inside the project folder and refuses a symlinked Wavi Notes', async () => {
    const folder = projectFolder('Linked Notes');
    const outside = mkdtempSync(join(tmpdir(), 'wavi-outside-'));
    try {
      const { command } = executor(folder);
      // Linked before the preview: refused up front.
      symlinkSync(outside, join(folder, NOTES_FOLDER));
      expect(await command('preview_session_report', { projectId: 'glass' })).toMatchObject({ status: 'denied', reason: expect.stringContaining('is a link') });
      rmSync(join(folder, NOTES_FOLDER));
      // Linked after the preview: the write refuses too, and nothing lands outside.
      const approval = previewOf(await command('preview_session_report', { projectId: 'glass' }));
      expect(approval.filePath!.startsWith(join(realpathSync(folder), NOTES_FOLDER))).toBe(true);
      symlinkSync(outside, join(folder, NOTES_FOLDER));
      expect(await command('write_session_report', { projectId: 'glass', approvalToken: approval.token })).toMatchObject({ status: 'denied' });
      expect(readdirSync(outside)).toEqual([]);
      // Even a link that points back inside the project is not followed.
      rmSync(join(folder, NOTES_FOLDER));
      mkdirSync(join(folder, 'Elsewhere'));
      symlinkSync(join(folder, 'Elsewhere'), join(folder, NOTES_FOLDER));
      expect(planReportTarget(folder, new Date(NOW))).toMatchObject({ status: 'denied' });
      rmSync(join(folder, NOTES_FOLDER));
      writeFileSync(join(folder, NOTES_FOLDER), 'not a folder');
      expect(planReportTarget(folder, new Date(NOW))).toMatchObject({ status: 'denied', reason: expect.stringContaining('is a file') });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a file name or content that was not what the preview approved', async () => {
    const folder = projectFolder('Tampered');
    const content = '# Session notes: Tampered\n';
    expect(await writeReportFile(folder, { fileName: '../escape.md', content, sha256: sha(content) })).toMatchObject({ status: 'denied' });
    expect(await writeReportFile(folder, { fileName: 'notes.md', content, sha256: sha(content) })).toMatchObject({ status: 'denied' });
    expect(await writeReportFile(folder, { fileName: reportFileName(new Date(NOW)), content, sha256: sha('something else') }))
      .toMatchObject({ status: 'denied', reason: expect.stringContaining('changed since you approved') });
    expect(existsSync(join(folder, NOTES_FOLDER))).toBe(false);
    const written = await writeReportFile(folder, { fileName: reportFileName(new Date(NOW)), content, sha256: sha(content) });
    if ('status' in written) throw new Error(written.reason);
    expect(written.sha256).toBe(sha(readFileSync(written.filePath)));
  });
});

// ── The mix hand-off workflow, end to end through the real executor ─────

describe('mix_handoff workflow', () => {
  const asRun = (result: WorkflowResult): WorkflowRun => {
    if (result.status !== 'workflow') throw new Error(JSON.stringify(result));
    return result.run;
  };
  function handoff(folder: string) {
    const { command } = executor(folder);
    let id = 0;
    const run = createWorkflowRunner({ execute: command, session: () => 'session-a', now: () => NOW, newId: () => `run-${++id}` });
    return { command, run: (args: Record<string, unknown>, remote = false) => run({ projectId: 'glass', ...args }, remote ? { remote: true } : {}) };
  }

  it('runs the checks at once, reports the ones that fail, and asks for one approval holding the exact note', async () => {
    const folder = projectFolder('Handoff Preview');
    const { run } = handoff(folder);
    const paused = asRun(await run({ workflow: 'mix_handoff', reader: 'mix engineer' }));
    expect(paused.steps.map(step => [step.tool, step.status])).toEqual([
      // No Stems folder is indexed, and this executor has no version compare: both are reported, neither stops the run.
      ['check_stems', expect.stringMatching(/^(?:failed|unavailable)$/)],
      ['check_mix', 'verified'],
      ['compare_mix_versions', 'unavailable'],
      ['preview_session_report', 'awaiting_approval'],
    ]);
    expect(paused.steps[0].reason).toBeTruthy();
    expect(paused.status).toBe('awaiting_approval');
    expect(paused.recovery).toEqual(['approve', 'skip', 'cancel']);
    expect(paused.steps.filter(step => step.approval === 'required')).toHaveLength(1);
    const note = paused.steps[3];
    expect(note.confirmTool).toBe('write_session_report');
    expect(note.approvalDocument).toContain('# Session notes: Glass Harbor');
    expect(note.approvalDocument).toContain('- For: mix engineer');
    expect(note.approvalSummary).toContain('Nothing is uploaded or shared.');
    expect(existsSync(join(realpathSync(folder), NOTES_FOLDER))).toBe(false);
  });

  it('writes exactly the previewed bytes on approval and refuses the token a second time', async () => {
    const folder = projectFolder('Handoff Approve');
    const { run, command } = handoff(folder);
    const paused = asRun(await run({ workflow: 'mix_handoff' }));
    const note = paused.steps[3];
    expect(note.approvalDocument).not.toContain('- For:');
    const done = asRun(await run({ runId: paused.runId, decision: 'approve', approvalToken: note.approvalToken }));
    expect(done.status).toBe('completed');
    const written = done.steps[3];
    expect(written.status).toBe('verified');
    expect(written.approvalToken).toBeUndefined();
    const file = join(realpathSync(folder), NOTES_FOLDER, reportFileName(new Date(NOW)));
    const onDisk = readFileSync(file);
    expect(onDisk.toString('utf8')).toBe(note.approvalDocument);
    expect(written.evidence).toContain(`sha256:${sha(onDisk)}`);
    expect(written.summary).toContain('Nothing was uploaded or shared.');
    // Reuse: the run is over, and the token itself was consumed by the write.
    expect(await run({ runId: paused.runId, decision: 'approve', approvalToken: note.approvalToken })).toMatchObject({ status: expect.stringMatching(/^(?:denied|not_found)$/) });
    expect(await command('write_session_report', { projectId: 'glass', approvalToken: note.approvalToken })).toMatchObject({ status: 'expired' });
    expect(readdirSync(join(realpathSync(folder), NOTES_FOLDER))).toEqual([reportFileName(new Date(NOW))]);
  });

  it('refuses an approval with another run’s token, and a second hand-off never overwrites the first note', async () => {
    const folder = projectFolder('Handoff Twice');
    const { run } = handoff(folder);
    const first = asRun(await run({ workflow: 'mix_handoff' }));
    const second = asRun(await run({ workflow: 'mix_handoff', reader: 'mixer' }));
    expect(await run({ runId: second.runId, decision: 'approve', approvalToken: first.steps[3].approvalToken })).toMatchObject({ status: 'denied' });
    asRun(await run({ runId: first.runId, decision: 'approve', approvalToken: first.steps[3].approvalToken }));
    const done = asRun(await run({ runId: second.runId, decision: 'approve', approvalToken: second.steps[3].approvalToken }));
    expect(done.steps[3].summary).toContain('already existed, so Studio used a new name');
    const notes = join(realpathSync(folder), NOTES_FOLDER);
    const name = reportFileName(new Date(NOW));
    expect(readdirSync(notes).sort()).toEqual([name, name.replace(/\.md$/, ' (2).md')].sort());
    expect(readFileSync(join(notes, name), 'utf8')).toBe(first.steps[3].approvalDocument);
    expect(readFileSync(join(notes, name.replace(/\.md$/, ' (2).md')), 'utf8')).toBe(second.steps[3].approvalDocument);
  });

  it('from a phone returns the receipts and the note text with no approval token, and writes nothing', async () => {
    const folder = projectFolder('Handoff Remote');
    const { run } = handoff(folder);
    const remote = asRun(await run({ workflow: 'mix_handoff', reader: 'mix engineer' }, true));
    expect(remote.status).toBe('completed');
    expect(remote.steps.every(step => step.effect === 'read_only' && step.approval === 'none' && !step.approvalToken && !step.confirmTool)).toBe(true);
    const note = remote.steps[3];
    expect(note.status).toBe('verified');
    expect(note.summary).toContain('Nothing was written');
    expect(note.evidence).toContain('# Session notes: Glass Harbor');
    expect(note.evidence).toContain('- For: mix engineer');
    expect(JSON.stringify(remote)).not.toMatch(/approvalToken/);
    // A phone run takes no decision, from the phone or from anywhere else.
    expect(await run({ runId: remote.runId, decision: 'retry' })).toMatchObject({ status: 'not_found' });
    expect(existsSync(join(realpathSync(folder), NOTES_FOLDER))).toBe(false);
  });
});
