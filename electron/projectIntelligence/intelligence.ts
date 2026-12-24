/**
 * Project intelligence: the read-only answers behind "Which plugins am I
 * missing?", "What is preventing this project from opening in another DAW?",
 * "What did Maya change?" and "Summarize this session".
 *
 * Each function turns observed state (the project manifest, Studio's published
 * review notes, receipts Studio itself produced) into one verified receipt or
 * an honest failure. Rules:
 *   - A collaborator is named only from authenticated review notes or a
 *     checksum-verified Room contribution, never from a file or track name.
 *   - A plugin is "missing" only as an inference from installed bundle names.
 *   - Nothing here claims a DAW executed anything.
 *
 * Pure: no I/O. The command executor supplies the inputs.
 */
import type { ProjectManifest } from '../projectManifest/manifest';
import { DAW_CAPABILITIES, isKnownDaw, type DawId } from '../projectManifest/capabilities';
import type { ReviewVersion } from '../reviewNotes';

export type IntelligenceResult =
  | { status: 'verified'; summary: string; evidence: string[]; collaborator?: string }
  | { status: 'not_found' | 'unavailable' | 'ambiguous'; reason: string };

export interface RecentAction {
  tool: string;
  summary: string;
  at: string;
}

const list = (items: string[]) => items.length <= 2 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
const plural = (count: number, singular: string, pluralForm = singular + 's') => `${count} ${count === 1 ? singular : pluralForm}`;
const normalizeName = (name: string) => name.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

/** Authors of published review notes. The only collaborator identity Studio authenticates for notes. */
export function collaboratorsFromNotes(versions: ReviewVersion[]): Array<{ name: string; noteCount: number; versionNumbers: number[] }> {
  const byName = new Map<string, { name: string; noteCount: number; versionNumbers: Set<number> }>();
  for (const version of versions) {
    for (const note of version.notes) {
      const key = normalizeName(note.author);
      if (!key) continue;
      const entry = byName.get(key) ?? { name: note.author.trim(), noteCount: 0, versionNumbers: new Set<number>() };
      entry.noteCount += 1;
      entry.versionNumbers.add(version.versionNumber);
      byName.set(key, entry);
    }
  }
  return [...byName.values()]
    .map((entry) => ({ name: entry.name, noteCount: entry.noteCount, versionNumbers: [...entry.versionNumbers].sort((a, b) => a - b) }))
    .sort((a, b) => b.noteCount - a.noteCount || a.name.localeCompare(b.name));
}

export function missingDependencies(manifest: ProjectManifest): IntelligenceResult {
  if (manifest.plugins.status === 'unavailable' && manifest.missingResources.length === 0) {
    return { status: 'unavailable', reason: manifest.plugins.reason };
  }
  const plugins = manifest.missingResources.filter((resource) => resource.kind === 'plugin');
  const audio = manifest.missingResources.filter((resource) => resource.kind !== 'plugin');
  const unknownPlugins = manifest.plugins.status === 'observed'
    ? manifest.plugins.value.filter((plugin) => plugin.installation.state === 'unknown') : [];
  const parts: string[] = [];
  if (plugins.length) parts.push(`Likely missing plugins: ${list(plugins.map((plugin) => plugin.name))}. No installed plug-in bundle matches their names.`);
  if (audio.length) parts.push(`Missing files: ${list(audio.map((resource) => resource.name))}.`);
  if (unknownPlugins.length) parts.push(`Couldn’t check ${plural(unknownPlugins.length, 'plugin')}: ${unknownPlugins[0].installation.state === 'unknown' ? unknownPlugins[0].installation.reason : ''}`.trim());
  if (manifest.plugins.status === 'unavailable') parts.push(`Plugins weren’t read: ${manifest.plugins.reason}`);
  if (!parts.length) {
    const checked = manifest.plugins.status === 'observed' ? manifest.plugins.value.length : 0;
    return { status: 'verified', summary: `${manifest.projectName}: nothing missing. ${plural(checked, 'plugin')} checked against installed bundles, every referenced file found.`, evidence: [`manifest:${manifest.generatedAt}`] };
  }
  return {
    status: 'verified',
    summary: `${manifest.projectName}: ${parts.join(' ')}`,
    evidence: [`manifest:${manifest.generatedAt}`, ...manifest.missingResources.map((resource) => `${resource.kind}:${resource.name}`)],
  };
}

export function crossDawBlockers(manifest: ProjectManifest, targetDawId?: string): IntelligenceResult {
  const daw = manifest.daw;
  if (daw.status !== 'observed') return { status: 'unavailable', reason: daw.status === 'unavailable' ? daw.reason : 'The DAW was not observed.' };
  const sourceName = daw.value.displayName;
  if (targetDawId !== undefined && !isKnownDaw(targetDawId)) {
    return { status: 'not_found', reason: `Wavi doesn’t know the DAW “${targetDawId}”. Try Ableton Live, FL Studio, REAPER, Logic Pro or Pro Tools.` };
  }
  const targets = manifest.compatibility.filter((entry) =>
    targetDawId ? entry.targetDawId === targetDawId : entry.targetDawId !== daw.value.id);
  if (targetDawId === daw.value.id) {
    return { status: 'verified', summary: `${manifest.projectName} is ${/^(?:[aeiou]|FL\b)/i.test(sourceName) ? 'an' : 'a'} ${sourceName} project, so it opens natively there.`, evidence: [`daw:${targetDawId}`] };
  }
  const lines = targets.map((entry) => `${entry.targetDisplayName}: ${entry.tier === 'stems' ? 'stems, MIDI and tempo only' : entry.tier === 'render' ? 'a single mixdown only' : entry.tier === 'none' ? 'nothing usable' : entry.tier}`);
  const missing = manifest.missingResources.map((resource) => resource.name);
  const losses = targets[0]?.losses ?? [];
  // The opening sentence already says another DAW can't open the file, so that loss is not
  // repeated. Only the first letter is lowered so names like DAW and MIDI keep their case.
  const handoffLosses = losses
    .filter((loss) => !/original project file cannot be opened/i.test(loss))
    .map((loss) => loss.replace(/\.$/, '').split(' — ')[0])
    .map((loss) => /^[A-Z][A-Z]/.test(loss) ? loss : loss.charAt(0).toLowerCase() + loss.slice(1));
  const summary = [
    `${manifest.projectName} is ${/^(?:[aeiou]|FL\b)/i.test(sourceName) ? 'an' : 'a'} ${sourceName} project. Another DAW can’t open the ${sourceName} file; Wavi hands off stems instead of converting it.`,
    lines.length ? `${lines.join('. ')}.` : '',
    handoffLosses.length ? `Lost in a handoff: ${list(handoffLosses)}.` : '',
    missing.length ? `Fix first: ${list(missing)} ${missing.length === 1 ? 'is' : 'are'} missing.` : '',
  ].filter(Boolean).join(' ');
  return { status: 'verified', summary, evidence: [`manifest:${manifest.generatedAt}`, ...targets.map((entry) => `${entry.targetDawId}:${entry.tier}`)] };
}

export function collaboratorActivity(author: string, versions: ReviewVersion[]): IntelligenceResult {
  const requested = normalizeName(author);
  if (!requested) return { status: 'not_found', reason: 'Name the collaborator.' };
  const matchingAuthors = new Set<string>();
  const notes: Array<{ versionNumber: number; note: ReviewVersion['notes'][number] }> = [];
  for (const version of versions) {
    for (const note of version.notes) {
      const candidate = normalizeName(note.author);
      if (candidate === requested || candidate.startsWith(requested + ' ')) {
        matchingAuthors.add(candidate);
        notes.push({ versionNumber: version.versionNumber, note });
      }
    }
  }
  if (matchingAuthors.size > 1) {
    return { status: 'ambiguous', reason: `More than one collaborator matches “${author}”: ${list([...matchingAuthors])}. Use the full name.` };
  }
  if (!notes.length) return { status: 'not_found', reason: `No published review notes from ${author} in this project.` };
  notes.sort((a, b) => (b.note.createdAt ?? '').localeCompare(a.note.createdAt ?? '') || b.versionNumber - a.versionNumber);
  const name = notes[0].note.author.trim();
  const shown = notes.slice(0, 3).map(({ versionNumber, note }) => {
    const minutes = Math.floor(note.timestampSeconds / 60);
    const seconds = String(Math.floor(note.timestampSeconds % 60)).padStart(2, '0');
    return `v${versionNumber} at ${minutes}:${seconds}: “${note.text}”`;
  });
  return {
    status: 'verified',
    summary: `${name} left ${plural(notes.length, 'review note')}: ${shown.join('; ')}${notes.length > 3 ? '; …' : ''}. Wavi sees ${name}’s published notes and verified Room contributions, not edits made inside the session.`,
    evidence: notes.map(({ note }) => note.commentId),
    collaborator: name,
  };
}

export function projectSummary(input: {
  projectName: string;
  manifest: ProjectManifest;
  reviewVersions: ReviewVersion[] | null;
  recentActions: RecentAction[];
}): IntelligenceResult {
  const { manifest } = input;
  const facts: string[] = [];
  if (manifest.daw.status === 'observed') facts.push(manifest.daw.value.displayName);
  if (manifest.tempoBpm.status === 'observed') facts.push(`${manifest.tempoBpm.value} BPM`);
  if (manifest.key.status === 'observed') facts.push(`key ${manifest.key.value}`);
  if (manifest.tracks.status === 'observed') facts.push(plural(manifest.tracks.value.length, 'track'));
  if (manifest.plugins.status === 'observed') facts.push(plural(manifest.plugins.value.filter((plugin) => plugin.format !== 'native').length, 'third-party plugin'));
  facts.push(plural(manifest.indexedAssets.stems.length, 'indexed stem'));
  const sentences = [`${input.projectName}: ${facts.join(', ')}.`];
  if (manifest.tracks.status === 'unavailable') sentences.push(`Tracks and plugins weren’t read: ${manifest.tracks.reason}`);
  if (manifest.missingResources.length) {
    const names = manifest.missingResources.map((resource) => resource.name);
    const shown = names.length > 3 ? [...names.slice(0, 3), `${names.length - 3} more`] : names;
    sentences.push(`${plural(names.length, 'thing')} missing: ${list(shown)}.`);
  }
  if (input.reviewVersions) {
    const collaborators = collaboratorsFromNotes(input.reviewVersions);
    const latest = input.reviewVersions.reduce<number | null>((max, version) => max === null || version.versionNumber > max ? version.versionNumber : max, null);
    if (latest !== null) sentences.push(`Latest published version: v${latest}.`);
    if (collaborators.length) sentences.push(`Review notes from ${list(collaborators.map((collaborator) => `${collaborator.name} (${collaborator.noteCount})`))}.`);
  } else {
    sentences.push('Published review notes weren’t available.');
  }
  if (input.recentActions.length) sentences.push(`Last verified action: ${input.recentActions[0].summary}`);
  return { status: 'verified', summary: sentences.join(' '), evidence: [`manifest:${manifest.generatedAt}`] };
}

/**
 * "What changed since yesterday?": the newest confirmed version made before the
 * cutoff is the baseline, compared with the newest version. Versions are newest first.
 */
export function baselineBefore<V extends { id: string; created_at: string }>(versions: V[], cutoff: Date): { baseline: V; latest: V } | null {
  const latest = versions[0];
  const baseline = versions.find((version) => Date.parse(version.created_at) < cutoff.getTime());
  if (!latest || !baseline || baseline.id === latest.id) return null;
  return { baseline, latest };
}

export function dawDisplayName(dawId: DawId): string {
  return DAW_CAPABILITIES[dawId].displayName;
}
