/**
 * Project changes: the answer behind "What changed in Glass Harbor?", "What changed since I published?" and
 * "What changed since I published v4?".
 *
 * Read-only. It sends, publishes and writes nothing, and it never guesses what happened inside the DAW. The
 * baseline is a published version: the newest one, or the one asked for, from the published review notes read
 * (the server's list of published versions, the read next_fixes and note_followup use). What it reports since
 * then comes only from what Studio recorded or measured:
 *   1. The publish itself. Studio's own publish record for that version (signed-in account only) names the file
 *      it was published from and when. A version published from another computer, or before Studio kept
 *      publish records, has none: then Wavi doesn't know the file or the time, and says renders and files since
 *      were not checked rather than guessing a time.
 *   2. The published file itself, hashed every time a publish record names it: when its sha256 no longer matches
 *      what Studio published, the receipt says it changed on disk after the publish (a re-bounce over the same
 *      name is common), so it never reads as "nothing changed". It is reported there once, never as a render or
 *      an other file.
 *   3. New full mix or master renders of the same kind as the published file, modified after the publish (the
 *      newerRenders rule note_followup uses, with the publish time as the only cutoff). The newest is measured
 *      against the published file over the whole file, as Mix Check measures: Bounce Insight's measurement of
 *      exactly those bytes when it has one, otherwise the analyser at background priority. Both files are hashed
 *      before and after, and the published file must still hash to what Studio published; anything else is "not
 *      measured" with the reason. Mono against stereo, or renders of different lengths, keep the number out of
 *      the summary (send_readiness' and note_followup's rule); it and the caveat stay in the evidence.
 *   4. Open collaborator notes on that version and newer ones, with next_fixes' rules (resolved notes and the
 *      producer's own notes left out; unknown resolution counts only on the newest published version).
 *   5. Other indexed files of the project whose modified time is after the publish (names only). The index
 *      records modified times, not who changed a file or what changed inside it.
 * Track and plugin edits inside the project are not visible to Wavi, and it measures the whole mix, so the
 * receipt says so. Names only, never paths; the phone gets no checksum prefixes.
 */
import type { MixAnalysis, MixAnalysisFailure } from '../mixCheck/analysis';
import { DURATION_SAME_SECONDS, formatLabel } from '../mixCheck/mixVersions';
import type { MixFileRow } from '../mixCheck/mixCheck';
import { NOTES_SHOWN, noteClock, shortText } from '../collabNotes/noteInsight';
import type { ReviewNote, ReviewVersion } from '../reviewNotes';
import { intentRoutesExactly, type ExactRoute } from '../agentRoute';
import { clock, type InsightSnapshot } from './insightLog';
import type { NotesRead } from './nextFixes';
import { loudnessWords, newerRenders, truePeakWords, type PublishedRender, type RenderCandidate } from './noteFollowup';
import { unreliableCaveats } from './noteReplyDraft';

type Failure = { status: 'not_found' | 'unavailable' | 'ambiguous' | 'denied'; reason: string };
type Measurement = MixAnalysis | MixAnalysisFailure;

export interface ProjectChangesDeps {
  /** The published review notes read, as next_fixes reads it: the published versions and their notes. */
  notes: () => Promise<NotesRead>;
  /** Studio's publish record for one published version (signed-in account only). Null when there is none. */
  published: (versionId: string) => PublishedRender | null;
  insights: () => InsightSnapshot;
  projectFiles: () => MixFileRow[];
  /** sha256 of a file, or null when it cannot be read. */
  hash: (filePath: string) => Promise<string | null>;
  /** Bounce Insight's whole-file measurement of exactly these bytes this run, if it has one. */
  cachedAnalysis?: (filePath: string, checksum: string) => MixAnalysis | null;
  /** Mix Check's analyser over the whole file, at background priority. */
  analyze: (filePath: string) => Promise<Measurement>;
  /** The composer's matcher through the window; a next command is offered only when it routes exactly. */
  matchIntent?: (text: string) => Promise<unknown>;
  /** False once the Studio session changed; checked after every wait. */
  current: () => boolean;
  now: () => number;
}

export const NOT_SEEN = 'Wavi measures the whole mix, so it can\u2019t say which instrument changed, and it can\u2019t see track or plugin edits inside the project.';
/** How many other changed files the summary names; the evidence lists up to FILES_LISTED. */
const FILES_NAMED = 3;
const FILES_LISTED = 10;
const RENDERS_NAMED = 3;

const time = (value: string | null | undefined) => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const one = (value: number) => (Math.round(value * 10) / 10).toFixed(1).replace(/^-0\.0$/, '0.0');
const plural = (amount: number, word: string) => `${amount} ${word}${amount === 1 ? '' : 's'}`;
const stop = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
const list = (items: string[]) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const lufs = (value: number | null) => (value === null ? 'unavailable' : `${one(value)} LUFS`);
const dbtp = (value: number | null) => (value === null ? 'unavailable' : `${Number(one(value)) > 0 ? '+' : ''}${one(value)} dBTP`);
const changed: Failure = { status: 'denied', reason: 'The Studio session changed.' };

// Phrases the composer already routes (agentIntent.ts). Offered only once the matcher confirms the exact route.
// The project is named so the follow-up runs on the project asked about, not on whichever one is selected; a name
// that doesn't round-trip through the matcher drops the command rather than losing the project.
const followupCommand = (author: string, projectName: string): { command: string; route: ExactRoute } => ({
  command: `Did I address ${author}'s note on ${projectName}?`,
  route: { tool: 'note_followup', fields: { author }, project: { name: projectName } } });

/**
 * Caveats that change what a whole-file loudness difference means, worded as note_followup words them so
 * unreliableCaveats (send_readiness' and note_followup's rule) reads the same tags: mono against stereo moves
 * loudness by about 3 LU by itself, and a different length is a different stretch of audio.
 */
export function wholeFileCaveats(olderName: string, older: MixAnalysis, newerName: string, newer: MixAnalysis): { caveats: string[]; evidence: string[] } {
  const caveats: string[] = [];
  const evidence: string[] = [];
  const olderFormat = formatLabel(older), newerFormat = formatLabel(newer);
  if (olderFormat !== newerFormat) {
    caveats.push(`Format changed from ${olderFormat} to ${newerFormat}.`);
    evidence.push(`caveat | format | ${olderName} ${olderFormat} | ${newerName} ${newerFormat}`);
  }
  if ((older.format.channels === 1) !== (newer.format.channels === 1)) {
    const [mono, stereo] = older.format.channels === 1 ? [olderName, newerName] : [newerName, olderName];
    caveats.push(`${mono} is mono and ${stereo} is stereo, so the loudness difference may be from the channel change: the same audio measures about 3 LU quieter as mono than as stereo.`);
    evidence.push(`caveat | channels | ${mono} mono, ${stereo} stereo | a mono file measures about 3 LU below the same audio in stereo (BS.1770), so the loudness difference may be from the channel change`);
  }
  const olderLength = older.format.durationSeconds, newerLength = newer.format.durationSeconds;
  if (Math.abs(olderLength - newerLength) > DURATION_SAME_SECONDS) {
    const by = one(Math.abs(olderLength - newerLength));
    caveats.push(`The renders differ in length by ${by} s (${noteClock(olderLength)} and ${noteClock(newerLength)}), so the whole-file numbers cover different audio.`);
    evidence.push(`caveat | length | ${olderName} ${noteClock(olderLength)}, ${newerName} ${noteClock(newerLength)} | differ by ${by} s (flagged above ${DURATION_SAME_SECONDS} s), so the whole-file numbers cover different audio`);
  }
  return { caveats, evidence };
}

type OpenNote = { note: ReviewNote; versionNumber: number; author: string };

/** Open collaborator notes on the baseline version and newer ones, next_fixes' rules, oldest version first. */
export function openNotesSince(versions: ReviewVersion[], baseline: number): OpenNote[] {
  const latest = Math.max(0, ...versions.map(version => version.versionNumber));
  const open: OpenNote[] = [];
  for (const version of versions) {
    if (version.versionNumber < baseline) continue;
    for (const note of version.notes) {
      if (note.resolved === true || note.authorIsViewer === true) continue;
      if (note.resolved !== false && version.versionNumber !== latest) continue;
      const author = note.author.replace(/\s+/gu, ' ').trim();
      if (author) open.push({ note, versionNumber: version.versionNumber, author });
    }
  }
  return open.sort((a, b) => a.versionNumber - b.versionNumber
    || (time(a.note.createdAt) ?? Infinity) - (time(b.note.createdAt) ?? Infinity) || a.note.timestampSeconds - b.note.timestampSeconds);
}

/** The newer render against the published one over the whole file, or why it wasn't measured. */
async function measureAgainstPublished(deps: ProjectChangesDeps, published: PublishedRender & { filePath: string }, olderHash: string | null, newer: RenderCandidate):
  Promise<{ older: MixAnalysis; newer: MixAnalysis; newerChecksum: string } | { notMeasured: string } | typeof changed> {
  const label = `the file Studio published as v${published.versionNumber}`;
  if (olderHash !== published.checksum) {
    return { notMeasured: olderHash === null
      ? `${published.fileName}, ${label}, couldn\u2019t be read, so Wavi didn\u2019t measure against it`
      : `${published.fileName} no longer matches ${label} (its sha256 changed), so Wavi didn\u2019t measure against it` };
  }
  const newerHash = await deps.hash(newer.file.file_path);
  if (!deps.current()) return changed;
  if (newerHash === null) return { notMeasured: `${newer.file.file_name} couldn\u2019t be read, so Wavi didn\u2019t measure it` };
  const measure = async (filePath: string, checksum: string) => deps.cachedAnalysis?.(filePath, checksum) ?? deps.analyze(filePath);
  const older = await measure(published.filePath, olderHash);
  if (!deps.current()) return changed;
  const newerAnalysis = await measure(newer.file.file_path, newerHash);
  if (!deps.current()) return changed;
  if (older.status !== 'verified') return { notMeasured: `Wavi couldn\u2019t measure ${published.fileName} (${older.reason.replace(/\.$/, '')})` };
  if (newerAnalysis.status !== 'verified') return { notMeasured: `Wavi couldn\u2019t measure ${newer.file.file_name} (${newerAnalysis.reason.replace(/\.$/, '')})` };
  // The measured bytes must still be the hashed ones; a render overwritten meanwhile is not reported.
  const [olderAfter, newerAfter] = await Promise.all([deps.hash(published.filePath), deps.hash(newer.file.file_path)]);
  if (!deps.current()) return changed;
  if (olderAfter !== olderHash || newerAfter !== newerHash) {
    return { notMeasured: 'a render changed on disk while Wavi measured it; ask again once the bounce has finished' };
  }
  return { older, newer: newerAnalysis, newerChecksum: newerHash };
}

export async function projectChanges(deps: ProjectChangesDeps, input: { projectName: string; version?: number; remote?: boolean }):
  Promise<{ summary: string; evidence: string[]; next: string[] } | Failure> {
  const { projectName } = input;
  const remote = input.remote === true;
  const notes = await deps.notes();
  if (!deps.current()) return changed;
  if (notes.status === 'failed') {
    return { status: 'unavailable', reason: `Wavi couldn\u2019t read the published versions of ${projectName} (${notes.reason}), so it doesn\u2019t know what was published.` };
  }
  const versions = notes.status === 'read' ? notes.versions : [];
  if (!versions.length) {
    return { status: 'not_found', reason: `${projectName} has no published version, so there is nothing to compare against. Ask \u201cWhat did Wavi notice in ${projectName}?\u201d for what Studio found this session.` };
  }
  const newest = [...versions].sort((a, b) => b.versionNumber - a.versionNumber)[0];
  const baseline = input.version === undefined ? newest : versions.find(version => version.versionNumber === input.version);
  if (!baseline) {
    return { status: 'not_found', reason: `${projectName} has no published v${input.version}. The newest published version is v${newest.versionNumber}.` };
  }
  const v = baseline.versionNumber;
  const record = deps.published(baseline.versionId);
  const now = deps.now();
  const evidence: string[] = [];
  const parts: string[] = [];
  const notChecked: string[] = [];
  const next: string[] = [];

  // 1. The publish.
  let head: string;
  if (record) {
    head = `Since you published v${v} of ${projectName} (${record.fileName}, ${clock(record.publishedAt, now)})`;
    evidence.push(`published | v${v} | ${record.fileName} | ${remote ? '' : `sha256 ${record.checksum.slice(0, 12)} | `}${clock(record.publishedAt, now)} | Studio\u2019s publish record on this account`);
  } else {
    head = `Since v${v} of ${projectName} was published`;
    evidence.push(`published | v${v} | no publish record from this Studio on this account | published from another computer or before Studio kept publish records, so Wavi doesn\u2019t know which file or when`);
    notChecked.push(`new renders and changed files, because Studio has no publish record for v${v} on this account and so doesn\u2019t know when it was published`);
  }

  // 2. The published file itself, then 3. new renders, the newest measured against the published file.
  let otherFiles: Array<{ file: MixFileRow; at: number }> = [];
  let publishedChanged = false;
  if (record) {
    const files = deps.projectFiles();
    const published = `${record.fileName}, the file Studio published as v${v}`;
    // Hashed every time, not only when a newer render needs measuring: a re-bounce over the published file's own
    // name leaves no new render, and without this the receipt would say nothing changed.
    let publishedHash: string | null = null;
    if (record.filePath) {
      publishedHash = await deps.hash(record.filePath);
      if (!deps.current()) return changed;
      const row = files.find(file => file.file_path === record.filePath);
      const touched = (time(row?.modified_at) ?? -Infinity) > (time(record.publishedAt) ?? Infinity);
      if (publishedHash === record.checksum) {
        evidence.push(`published file | ${record.fileName} | ${remote ? '' : `sha256 ${publishedHash.slice(0, 12)} | `}still matches what Studio published as v${v}${touched ? ' (its modified time is after the publish, but the bytes are the same)' : ''}`);
      } else if (publishedHash === null) {
        evidence.push(`published file | ${record.fileName} | couldn\u2019t be read`);
        notChecked.push(`whether ${published}, changed since the publish, because it couldn\u2019t be read`);
      } else {
        publishedChanged = true;
        evidence.push(`published file | ${record.fileName} | ${remote ? '' : `sha256 ${publishedHash.slice(0, 12)} against ${record.checksum.slice(0, 12)} | `}no longer matches what Studio published as v${v} | changed on disk after the publish`);
      }
    } else {
      evidence.push(`published file | ${record.fileName} | the recorded path no longer resolves inside the project folder`);
      notChecked.push(`whether ${published}, changed since the publish, because its recorded path no longer resolves inside the project folder`);
    }

    // The publish time is the only cutoff. newerRenders also waits for the published file's own modified time,
    // so with the published row left in, a render made before the published file was overwritten would drop
    // out of the renders and come back as an "other indexed file". The published file is reported above.
    const others = files.filter(file => file.file_path !== record.filePath);
    const renders = newerRenders({ snapshot: deps.insights(), files: others, published: record });
    for (const render of renders) {
      evidence.push(`render | ${render.file.file_name} | ${render.source === 'bounce_insight' ? 'measured by Bounce Insight' : 'modified'} at ${clock(render.at, now)} | modified after the publish`);
    }
    if (!renders.length) {
      parts.push(`no new full ${/master/i.test(record.fileName) ? 'master' : 'mix'} render`);
    } else {
      const named = renders.slice(0, RENDERS_NAMED).map(render => render.file.file_name);
      const more = renders.length > named.length ? ` and ${renders.length - named.length} more` : '';
      let renderPart = `${plural(renders.length, 'new render')}, ${list(named)}${more}`;
      if (record.filePath) {
        const measured = await measureAgainstPublished(deps, { ...record, filePath: record.filePath }, publishedHash, renders[0]);
        if ('status' in measured) return measured;
        if ('notMeasured' in measured) {
          renderPart += ` (not measured: ${measured.notMeasured})`;
          evidence.push(`not measured | ${renders[0].file.file_name} | ${measured.notMeasured}`);
        } else {
          const newestName = renders[0].file.file_name;
          const subject = renders.length > 1 ? `the newest, ${newestName},` : 'it';
          const caveats = wholeFileCaveats(record.fileName, measured.older, newestName, measured.newer);
          const withheld = unreliableCaveats(caveats.caveats);
          const loud = loudnessWords(measured.newer.loudness.integratedLufs, measured.older.loudness.integratedLufs);
          const peak = truePeakWords(measured.newer.peaks.truePeakDbtp, measured.older.peaks.truePeakDbtp);
          if (withheld.length) {
            // A number across mono and stereo, or across different lengths, would read as a change in the mix.
            renderPart += `. Wavi measured ${subject} against ${published}, over the whole file, but the renders ${withheld.map(tag => (tag === 'lengths differ' ? 'differ in length' : 'are mono and stereo')).join(' and ')}, so the number is only in the evidence`;
          } else {
            renderPart += loud
              ? `. Over the whole file ${subject} is ${loud} ${published}${peak ? `, and ${peak}` : ''}`
              : `. ${newestName}\u2019s loudness couldn\u2019t be compared with ${published} (${measured.newer.loudness.unavailableReason ?? measured.older.loudness.unavailableReason ?? 'too quiet to gate'})${peak ? `; ${peak}` : ''}`;
          }
          evidence.push(`measured | ${newestName} against ${published} | whole file | ${lufs(measured.newer.loudness.integratedLufs)} against ${lufs(measured.older.loudness.integratedLufs)} integrated, true peak ${dbtp(measured.newer.peaks.truePeakDbtp)} against ${dbtp(measured.older.peaks.truePeakDbtp)}${remote ? '' : ` | sha256 ${measured.newerChecksum.slice(0, 12)} against ${record.checksum.slice(0, 12)}`}`);
          evidence.push(...caveats.evidence);
        }
      } else {
        renderPart += ` (not measured: ${record.fileName} is no longer inside the project folder)`;
        evidence.push(`not measured | ${renders[0].file.file_name} | the recorded path of ${record.fileName} no longer resolves inside the project folder`);
      }
      parts.push(renderPart);
    }

    // 5. Other indexed files changed since the publish (computed here, said after the notes).
    const since = time(record.publishedAt);
    const listed = new Set(renders.map(render => render.file.file_path));
    otherFiles = since === null ? [] : others
      .filter(file => file.local_status !== 'missing' && !listed.has(file.file_path))
      .map(file => ({ file, at: time(file.modified_at) }))
      .filter((item): item is { file: MixFileRow; at: number } => item.at !== null && item.at > since)
      .sort((a, b) => b.at - a.at || a.file.file_name.localeCompare(b.file.file_name));
    for (const item of otherFiles.slice(0, FILES_LISTED)) evidence.push(`file | ${item.file.file_name} | modified at ${clock(item.at, now)}`);
    if (otherFiles.length > FILES_LISTED) evidence.push(`file | ${otherFiles.length - FILES_LISTED} more | modified after the publish`);
  }

  // 4. Open notes on that version and newer ones.
  const open = openNotesSince(versions, v);
  const scope = v === newest.versionNumber ? `on v${v}` : `on v${v} or later`;
  if (open.length) {
    const shown = open.slice(0, NOTES_SHOWN).map(item => `${item.author}${v === newest.versionNumber ? '' : ` on v${item.versionNumber}`} at ${noteClock(item.note.timestampSeconds)} \u201c${shortText(item.note.text)}\u201d`);
    parts.push(`${plural(open.length, 'open collaborator note')} ${scope}: ${shown.join('; ')}${open.length > shown.length ? `; ${open.length - shown.length} more` : ''}`);
    for (const item of open) {
      const state = item.note.resolved === false ? 'not marked resolved in the published review notes' : 'the published review notes do not say whether it is resolved';
      evidence.push(`note | ${item.author} | published v${item.versionNumber} | ${noteClock(item.note.timestampSeconds)} \u201c${shortText(item.note.text)}\u201d | ${state}`);
    }
  } else {
    parts.push(`no open collaborator notes ${scope}`);
  }

  if (record) {
    const others = otherFiles;
    // The published file is said once, here, and never folded into "no other indexed file changed" on its own.
    const changedOnDisk = publishedChanged ? `the file Studio published as v${v}, ${record.fileName}, changed on disk after the publish (its sha256 no longer matches)` : '';
    if (others.length) {
      const named = others.slice(0, FILES_NAMED).map(item => item.file.file_name);
      if (changedOnDisk) parts.push(changedOnDisk);
      parts.push(`${plural(others.length, 'other indexed file')} changed or added: ${list(named)}${others.length > named.length ? ` and ${others.length - named.length} more` : ''}`);
    } else {
      parts.push(changedOnDisk ? `${changedOnDisk}; no other indexed file changed` : 'no other indexed file changed');
    }
  }

  // Next steps: the composer's matcher must route each exactly.
  if (deps.matchIntent) {
    const authors = [...new Set(open.map(item => item.author))];
    for (const author of authors) {
      if (next.length >= 1) break;
      const candidate = followupCommand(author, projectName);
      try {
        if (intentRoutesExactly(await deps.matchIntent(candidate.command), candidate.route)) next.push(candidate.command);
      } catch { /* no confirmed route, no command */ }
      if (!deps.current()) return changed;
    }
  }

  for (const gap of notChecked) evidence.push(`not checked | ${gap}`);
  evidence.push(`not claimed | ${NOT_SEEN} File times are the index\u2019s modified times, not who changed a file.`);
  evidence.push(...next.map(command => `next | ${command}`));
  const notCheckedText = notChecked.length ? ` Not checked: ${notChecked.join('; ')}.` : '';
  const nextText = next.length ? ` Next: ${next.map(stop).join(' ')}` : '';
  const sentences = parts.map((part, index) => stop(index ? part.charAt(0).toUpperCase() + part.slice(1) : part));
  const summary = `${head}: ${sentences.join(' ')}${notCheckedText} ${NOT_SEEN}${nextText}`;
  return { summary, evidence, next };
}
