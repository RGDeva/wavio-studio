/**
 * Sample Scout: finds samples in the producer's OWN indexed library that fit
 * the session they are working on. No generation, no internet, no downloads.
 *
 * Every reason a sample is suggested says how Wavi knows it:
 *   observed  read from Studio's index (audio analysis of the file, or the role column)
 *   inferred  read from the file name ("kick_Am_140.wav"), which is evidence, not proof
 * Session facts come from the project manifest and keep its provenance. When the
 * session tempo or key is unavailable Sample Scout says so and ranks by role only.
 *
 * Pure: no I/O. The command executor supplies the manifest and the library rows.
 */
import type { ManifestField, ProjectManifest } from '../projectManifest/manifest';

/** One row of Studio's `files` table, as much of it as Sample Scout reads. */
export interface LibraryFile {
  id: string;
  file_path: string;
  file_name: string;
  file_type?: string | null;
  bpm: number | null;
  key_note: string | null;
  duration: number | null;
  role: string | null;
  project_id: string | null;
  checksum: string | null;
  local_status?: string | null;
}

export type Provenance = 'observed' | 'inferred';

export interface SampleReason {
  text: string;
  provenance: Provenance;
  /** Where the fact came from: "Studio audio analysis", "file name", "role column". */
  source: string;
  points: number;
  /** Set on key and tempo matches, so a caller can tell a musical fit from a role name alone. */
  fact?: 'key' | 'tempo';
}

export interface SampleCandidate {
  id: string;
  filePath: string;
  fileName: string;
  score: number;
  /** Canonical sample role ("kick", "vocal chop"), or null when nothing names one. */
  role: string | null;
  reasons: SampleReason[];
}

/** A broad part of an arrangement the session can have or lack. */
export type RoleFamily = 'drums' | 'bass' | 'vocals' | 'melodic';

export interface SessionGap {
  family: RoleFamily;
  /** True only when every track's role could be read from its name, so the gap is clear. */
  certain: boolean;
  text: string;
}

export interface SessionContext {
  projectId: string;
  tempoBpm: ManifestField<number>;
  key: ManifestField<string>;
  /**
   * Roles of the project's tracks. Track roles come from track names (the manifest
   * marks them inferred); the track list itself must be observed for a gap to count.
   */
  trackRoles: ManifestField<{ roles: string[]; unrecognizedTracks: number }>;
  /** A canonical role from parseSampleRole, or a family ("drums"). */
  requestedRole?: string;
  /** Files already in the project, so a suggestion is never something they already used. */
  inProject: { checksums: string[]; fileNames: string[] };
}

export interface ScoutResult {
  candidates: SampleCandidate[];
  /** Plain statements about what Sample Scout could not use, e.g. an unavailable key. */
  notes: string[];
  gaps: SessionGap[];
  considered: number;
  /** Matched the role but clash with the session key or tempo, so they were left out. */
  clashing: number;
}

export const DEFAULT_SAMPLE_LIMIT = 8;
export const MAX_SAMPLE_LIMIT = 20;

// ── Tokens ─────────────────────────────────────────────────────────────────

/** Lowercase word and number tokens. "Kick01_Am" -> kick, 01, am. */
export function nameTokens(fileName: string): string[] {
  const stem = fileName.replace(/\.[a-z0-9]{2,5}$/i, '');
  return (stem.toLowerCase().match(/[\p{L}]+|\p{N}+/gu) ?? []);
}

/** Canonical sample roles and the words producers put in file names for them. */
const ROLE_WORDS: Array<[string, string[]]> = [
  ['drums', ['drum', 'drums', 'drumloop', 'breakbeat', 'breaks']],
  ['kick', ['kick', 'kicks', 'kik', 'kck', 'bd', 'bassdrum']],
  ['snare', ['snare', 'snares', 'snr', 'sd', 'rim', 'rimshot']],
  ['clap', ['clap', 'claps', 'clp']],
  ['hat', ['hat', 'hats', 'hihat', 'hihats', 'hh', 'openhat', 'closedhat']],
  ['perc', ['perc', 'percs', 'percussion', 'shaker', 'tamb', 'tambourine', 'conga', 'bongo', 'tom', 'toms', 'cowbell']],
  ['808', ['808', '808s']],
  ['bass', ['bass', 'bassline', 'reese', 'sub']],
  ['vocal', ['vocal', 'vocals', 'vox', 'voc', 'acapella', 'acappella', 'adlib', 'adlibs']],
  ['chop', ['chop', 'chops', 'chopped']],
  ['pad', ['pad', 'pads', 'atmos', 'atmosphere', 'texture']],
  ['fx', ['fx', 'sfx', 'riser', 'impact', 'sweep', 'uplifter', 'downlifter', 'whoosh']],
  ['loop', ['loop', 'loops']],
  ['one-shot', ['oneshot', 'oneshots', 'shot', 'shots', 'hit']],
];

const ROLE_FAMILY: Record<string, RoleFamily | null> = {
  drums: 'drums', kick: 'drums', snare: 'drums', clap: 'drums', hat: 'drums', perc: 'drums',
  '808': 'bass', bass: 'bass', vocal: 'vocals', chop: 'vocals', pad: 'melodic', fx: null, loop: null, 'one-shot': null,
};

/** Words that mean a whole family when asked for ("find drums that fit"). */
const FAMILY_WORDS: Array<[RoleFamily, RegExp]> = [
  ['drums', /^(?:drums?|drum ?samples?|percussion)$/],
  ['bass', /^(?:bass(?:es)?|low ?end)$/],
  ['vocals', /^(?:vocals?|vox)$/],
  ['melodic', /^(?:melod(?:y|ies|ic)|chords?|keys|synths?)$/],
];

const ROLE_BY_WORD = new Map(ROLE_WORDS.flatMap(([role, list]) => list.map(word => [word, role] as const)));
/** Format words: they shape a request but are not an instrument on their own. */
const FORMAT_ROLES = new Set(['loop', 'one-shot']);

function joinedPair(tokens: string[], index: number): string | null {
  if (index + 1 >= tokens.length) return null;
  const pair = (tokens[index] + tokens[index + 1]).replace(/s$/, '');
  return ['hihat', 'oneshot', 'bassdrum'].includes(pair) ? pair : null;
}

function rolesInTokens(tokens: string[]): string[] {
  const found = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const pair = joinedPair(tokens, i);
    // "hi hat", "one shot", "bass drum" are two tokens in a file name.
    if (pair) { found.add(ROLE_BY_WORD.get(pair)!); i++; continue; }
    const role = ROLE_BY_WORD.get(tokens[i]);
    if (role) found.add(role);
  }
  return [...found];
}

/**
 * Canonical role for a spoken or typed phrase ("vocal chops" -> "vocal chop",
 * "kicks" -> "kick", "drums" -> "drums"). Null when any word is not a sample
 * role, so "find me a plugin that fits" is never read as a sample search.
 */
export function parseSampleRole(phrase: string): string | null {
  const cleaned = phrase.toLowerCase().replace(/[’']/g, '').replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^(?:some|a|an|any|the|good|nice|new|fresh|more|other)\s+/, '')
    .replace(/\s+(?:samples?|sounds?)$/, '').trim();
  if (!cleaned || /^(?:samples?|sounds?)$/.test(cleaned)) return null;
  for (const [family, pattern] of FAMILY_WORDS) if (pattern.test(cleaned)) return family;
  const tokens = cleaned.split(' ');
  const roles: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const pair = joinedPair(tokens, i);
    if (pair) { if (!roles.includes(ROLE_BY_WORD.get(pair)!)) roles.push(ROLE_BY_WORD.get(pair)!); i++; continue; }
    const singular = tokens[i].replace(/(?<=[a-z]{3})s$/, '');
    const role = ROLE_BY_WORD.get(tokens[i]) ?? ROLE_BY_WORD.get(singular);
    if (!role) return null;
    if (!roles.includes(role)) roles.push(role);
  }
  return roles.length ? roles.join(' ') : null;
}

// ── Keys ───────────────────────────────────────────────────────────────────

export interface MusicalKey { pitchClass: number; mode: 'major' | 'minor' }

const NOTE_INDEX: Record<string, number> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
const MAJOR_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const MINOR_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'];
/** Camelot wheel number for each major key's pitch class (8B = C major). */
const CAMELOT_MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];

export function keyName(key: MusicalKey): string {
  return `${(key.mode === 'major' ? MAJOR_NAMES : MINOR_NAMES)[key.pitchClass]} ${key.mode}`;
}

/**
 * Normalizes "A min", "Am", "A minor", "a-", "F#m", "Gb maj", "C", "Bbmin",
 * "A♭ minor" and Camelot codes ("8A") to a pitch class and mode. Null when the
 * text is not a key.
 */
export function normalizeKey(raw: string | null | undefined): MusicalKey | null {
  if (!raw) return null;
  const text = raw.trim().replace(/♯/g, '#').replace(/♭/g, 'b');
  const camelot = /^(1[0-2]|[1-9])\s*([ab])$/i.exec(text);
  if (camelot) {
    const number = Number(camelot[1]);
    const majorPc = CAMELOT_MAJOR.indexOf(number);
    return camelot[2].toLowerCase() === 'b' ? { pitchClass: majorPc, mode: 'major' } : { pitchClass: (majorPc + 9) % 12, mode: 'minor' };
  }
  const match = /^([a-g])\s*(#|b|sharp|flat)?\s*(major|maj|minor|min|m|-|dur|moll)?$/i.exec(text.replace(/\s+/g, ' '));
  if (!match) return null;
  // A lone lowercase "m" is minor ("Am", "bm"); a lone uppercase "M" is the major shorthand ("CM").
  const accidental = (match[2] ?? '').toLowerCase();
  let pitchClass = NOTE_INDEX[match[1].toLowerCase()];
  if (accidental === '#' || accidental === 'sharp') pitchClass += 1;
  if (accidental === 'b' || accidental === 'flat') pitchClass += 11;
  const modeText = match[3] ?? '';
  const minor = modeText === 'm' || /^(?:minor|min|-|moll)$/i.test(modeText);
  return { pitchClass: pitchClass % 12, mode: minor ? 'minor' : 'major' };
}

/** Key written in a file name, only when it carries an explicit mode ("Am", "C_major", "F#min"). */
export function keyFromFileName(fileName: string): MusicalKey | null {
  const stem = fileName.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/♯/g, '#').replace(/♭/g, 'b');
  // A bare letter ("Kick_B") is too often a variation label to read as a key.
  const pattern = /(?:^|[^a-z0-9#])([a-g])(#|b)?[ _-]?(major|maj|minor|min|m)(?![a-z])/gi;
  let match: RegExpExecArray | null;
  let found: MusicalKey | null = null;
  while ((match = pattern.exec(stem))) {
    const key = normalizeKey(`${match[1]}${match[2] ?? ''} ${match[3]}`);
    if (!key) continue;
    // Two different keys in one name ("Am_to_Cmaj") is not evidence of either.
    if (found && (found.pitchClass !== key.pitchClass || found.mode !== key.mode)) return null;
    found = key;
  }
  return found;
}

function fifthsPosition(key: MusicalKey): number {
  const relativeMajor = key.mode === 'major' ? key.pitchClass : (key.pitchClass + 3) % 12;
  return (relativeMajor * 7) % 12;
}

export type KeyRelation = 'same' | 'relative' | 'adjacent' | 'clash';

export function keyRelation(session: MusicalKey, sample: MusicalKey): KeyRelation {
  if (session.pitchClass === sample.pitchClass && session.mode === sample.mode) return 'same';
  const distance = (fifthsPosition(sample) - fifthsPosition(session) + 12) % 12;
  if (distance === 0) return 'relative';
  if ((distance === 1 || distance === 11) && session.mode === sample.mode) return 'adjacent';
  return 'clash';
}

// ── Tempo ──────────────────────────────────────────────────────────────────

/** Tempo written in a file name: "140bpm", "140 BPM", "bpm140", or a bare 60-200 number on a loop. */
export function bpmFromFileName(fileName: string, isLoopName: boolean): number | null {
  const stem = fileName.replace(/\.[a-z0-9]{2,5}$/i, '');
  const tagged = /(?:^|[^0-9])(\d{2,3})(?:\.\d+)?\s*[-_ ]?bpm|bpm\s*[-_ ]?(\d{2,3})(?![0-9])/i.exec(stem);
  if (tagged) {
    const value = Number(tagged[1] ?? tagged[2]);
    return value >= 50 && value <= 250 ? value : null;
  }
  if (!isLoopName) return null;
  const bare = nameTokens(fileName).map(Number).filter(value => Number.isInteger(value) && value >= 60 && value <= 200);
  return bare.length === 1 ? bare[0] : null;
}

export type TempoRelation = { kind: 'match' | 'half' | 'double'; sampleBpm: number } | { kind: 'clash'; sampleBpm: number };

/** Within 3% (at least 1 BPM) of the session tempo, or of half or double it. */
export function tempoRelation(sessionBpm: number, sampleBpm: number): TempoRelation {
  const near = (target: number) => Math.abs(sampleBpm - target) <= Math.max(1, target * 0.03);
  if (near(sessionBpm)) return { kind: 'match', sampleBpm };
  // A 140 loop in a 70 session plays at half time; a 70 loop in a 140 session at double time.
  if (near(sessionBpm * 2)) return { kind: 'half', sampleBpm };
  if (near(sessionBpm / 2)) return { kind: 'double', sampleBpm };
  return { kind: 'clash', sampleBpm };
}

// ── Library filtering ──────────────────────────────────────────────────────

const AUDIO_EXTENSION = /\.(wav|aiff?|flac|mp3|m4a|aac|ogg|opus)$/i;
/** Full-song renders are not samples. */
const RENDER_WORDS = new Set(['mix', 'mixdown', 'master', 'mastered', 'bounce', 'preview', 'reference', 'ref', 'premaster']);

export function isLibrarySample(file: LibraryFile): boolean {
  if (!AUDIO_EXTENSION.test(file.file_name)) return false;
  if (file.local_status === 'missing') return false;
  if (file.role === 'project' || file.role === 'analysis') return false;
  return !nameTokens(file.file_name).some(token => RENDER_WORDS.has(token));
}

// ── Session context ────────────────────────────────────────────────────────

export function sessionContextFromManifest(
  manifest: ProjectManifest | { reason: string },
  projectId: string,
  projectFiles: Array<{ file_name: string; checksum: string | null }>,
  requestedRole?: string,
): SessionContext {
  const inProject = {
    checksums: projectFiles.map(file => file.checksum).filter((value): value is string => !!value),
    fileNames: projectFiles.map(file => file.file_name),
  };
  if (!('schema' in manifest)) {
    const unavailable = { status: 'unavailable' as const, reason: manifest.reason };
    return { projectId, tempoBpm: unavailable, key: unavailable, trackRoles: unavailable, requestedRole, inProject };
  }
  if (manifest.audioReferences.status !== 'unavailable') {
    inProject.fileNames.push(...manifest.audioReferences.value.map(reference => reference.name));
  }
  const tracks = manifest.tracks;
  let trackRoles: SessionContext['trackRoles'];
  if (tracks.status === 'unavailable') trackRoles = { status: 'unavailable', reason: tracks.reason };
  else {
    const value = {
      roles: tracks.value.flatMap(track => track.role.status === 'unavailable' ? [] : [track.role.value]),
      // Returns, groups and the master carry no part of their own, so an unnamed one hides nothing.
      unrecognizedTracks: tracks.value.filter(track => track.role.status === 'unavailable' && (track.kind === 'audio' || track.kind === 'midi' || track.kind === 'unknown')).length,
    };
    trackRoles = tracks.status === 'observed' ? { status: 'observed', value, source: tracks.source }
      : { status: 'inferred', value, source: tracks.source, rule: tracks.rule };
  }
  return { projectId, tempoBpm: manifest.tempoBpm, key: manifest.key, trackRoles, requestedRole, inProject };
}

const TRACK_ROLE_FAMILY: Record<string, RoleFamily> = {
  drums: 'drums', bass: 'bass', vocals: 'vocals', harmony: 'vocals', keys: 'melodic', guitar: 'melodic', synth: 'melodic',
};
const FAMILY_LABEL: Record<RoleFamily, string> = { drums: 'drum', bass: 'bass', vocals: 'vocal', melodic: 'melodic (keys, synth or guitar)' };

/**
 * What the session lacks, only from the project's observed track list. A gap is
 * "certain" when every track's name told Wavi its role; otherwise an unnamed
 * "Audio 3" could be the drums and the gap is stated with that caveat.
 */
export function sessionGaps(context: SessionContext): SessionGap[] {
  if (context.trackRoles.status !== 'observed') return [];
  const { roles, unrecognizedTracks } = context.trackRoles.value;
  if (roles.length === 0 && unrecognizedTracks === 0) return [];
  const present = new Set(roles.map(role => TRACK_ROLE_FAMILY[role]).filter(Boolean));
  const families: RoleFamily[] = ['drums', 'bass', 'vocals', 'melodic'];
  return families.filter(family => !present.has(family)).map(family => ({
    family,
    certain: unrecognizedTracks === 0,
    text: unrecognizedTracks === 0
      ? `No ${FAMILY_LABEL[family]} track in the project (judged by track names).`
      : `No track is named like ${FAMILY_LABEL[family]} (${unrecognizedTracks} track${unrecognizedTracks === 1 ? ' has a name' : 's have names'} Wavi can't read a role from).`,
  }));
}

// ── Ranking ────────────────────────────────────────────────────────────────

const ANALYSIS = 'Studio audio analysis';
const FILE_NAME = 'file name';
/** File-name facts count for a little less than analysis: a name is a claim someone typed. */
const NAME_DISCOUNT = 5;
/** Drum one-shots work in any key; tonal ones (808, bass, vocal, pad) do not. */
const KEYLESS_ROLES = new Set(['drums', 'kick', 'snare', 'clap', 'hat', 'perc', 'fx']);

function roleColumnRoles(role: string | null): string[] {
  if (!role) return [];
  return rolesInTokens(role.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
}

function scoreFile(file: LibraryFile, context: SessionContext, sessionKey: MusicalKey | null, sessionBpm: number | null,
  sessionFacts: { key: Provenance | null; bpm: Provenance | null }, gaps: SessionGap[]): SampleCandidate | 'clash' | null {
  const tokens = nameTokens(file.file_name);
  const columnRoles = roleColumnRoles(file.role);
  const nameRoles = rolesInTokens(tokens);
  const roles = [...new Set([...columnRoles, ...nameRoles])];
  const instrumentRoles = roles.filter(role => !FORMAT_ROLES.has(role));
  const reasons: SampleReason[] = [];
  const roleSource = (role: string): { provenance: Provenance; source: string } =>
    columnRoles.includes(role) ? { provenance: 'observed', source: 'role column' } : { provenance: 'inferred', source: FILE_NAME };

  // A session fact that is itself inferred (e.g. tempo from a REAPER default) makes the match inferred too.
  const combine = (sampleFact: Provenance, sessionFact: Provenance | null): Provenance =>
    sampleFact === 'observed' && sessionFact === 'observed' ? 'observed' : 'inferred';

  if (context.requestedRole) {
    const family = FAMILY_WORDS.find(([name]) => name === context.requestedRole)?.[0];
    const wanted = family ? [] : context.requestedRole.split(' ');
    const matched = family ? instrumentRoles.filter(role => ROLE_FAMILY[role] === family) : wanted.filter(role => roles.includes(role));
    const instrumentWanted = wanted.filter(role => !FORMAT_ROLES.has(role));
    // "a kick loop" must at least be a kick; "vocal chops" may be named only "chop".
    if (!matched.length || (instrumentWanted.length && !matched.some(role => instrumentWanted.includes(role)))) return null;
    const full = family ? true : matched.length === wanted.length;
    // The role's points are shared across the words that matched, so naming both "vocal" and "chop" is not double credit.
    matched.forEach((role, index) => {
      const { provenance, source } = roleSource(role);
      const total = (full ? 40 : 25) - (provenance === 'inferred' ? NAME_DISCOUNT : 0);
      const share = Math.floor(total / matched.length);
      const points = index === 0 ? total - share * (matched.length - 1) : share;
      reasons.push({ text: source === 'role column' ? `tagged ${role} in Studio` : `named ${role}`, provenance, source, points });
    });
  } else {
    const gap = gaps.find(candidateGap => instrumentRoles.some(role => ROLE_FAMILY[role] === candidateGap.family));
    if (gap) {
      const role = instrumentRoles.find(candidate => ROLE_FAMILY[candidate] === gap.family)!;
      const { provenance, source } = roleSource(role);
      reasons.push({ text: `${source === 'role column' ? 'tagged' : 'named'} ${role}, and the session has no ${FAMILY_LABEL[gap.family]} track`,
        provenance: 'inferred', source: `${source} and track names`, points: gap.certain ? 25 : 15 });
    } else if (instrumentRoles.length) {
      const role = instrumentRoles[0];
      const { provenance, source } = roleSource(role);
      reasons.push({ text: source === 'role column' ? `tagged ${role} in Studio` : `named ${role}`, provenance, source, points: 5 });
    }
  }

  const loopName = roles.includes('loop') || /bpm/i.test(file.file_name);
  const oneShot = roles.includes('one-shot') || (!loopName && file.duration !== null && file.duration > 0 && file.duration < 2);
  const keyless = !roles.some(role => !KEYLESS_ROLES.has(role) && !FORMAT_ROLES.has(role)) && instrumentRoles.length > 0;

  if (sessionKey) {
    const observedKey = normalizeKey(file.key_note);
    const namedKey = observedKey ? null : keyFromFileName(file.file_name);
    const sampleKey = observedKey ?? namedKey;
    if (sampleKey) {
      const provenance = combine(observedKey ? 'observed' : 'inferred', sessionFacts.key);
      const source = observedKey ? ANALYSIS : FILE_NAME;
      const relation = keyRelation(sessionKey, sampleKey);
      const name = keyName(sampleKey);
      const discount = provenance === 'inferred' ? NAME_DISCOUNT : 0;
      if (relation === 'same') reasons.push({ text: `same key (${name})`, provenance, source, points: 30 - discount, fact: 'key' });
      else if (relation === 'relative') reasons.push({ text: `relative ${sampleKey.mode} (${name})`, provenance, source, points: 25 - discount, fact: 'key' });
      else if (relation === 'adjacent') reasons.push({ text: `${name} is a fifth away from ${keyName(sessionKey)}`, provenance, source, points: 15 - discount, fact: 'key' });
      // A tonal sample in a clashing key does not fit; it is counted, not suggested.
      else if (!keyless) return 'clash';
    }
  }

  if (sessionBpm !== null && !oneShot) {
    const observedBpm = file.bpm !== null && file.bpm > 0 ? file.bpm : null;
    const namedBpm = observedBpm === null ? bpmFromFileName(file.file_name, roles.includes('loop')) : null;
    const sampleBpm = observedBpm ?? namedBpm;
    // An analyzed tempo on a short hit is noise; only loops (by name or length) are tempo-matched.
    const loopLike = loopName || (file.duration !== null && file.duration >= 4);
    if (sampleBpm !== null && (loopLike || namedBpm !== null)) {
      const provenance = combine(observedBpm !== null ? 'observed' : 'inferred', sessionFacts.bpm);
      const source = observedBpm !== null ? ANALYSIS : FILE_NAME;
      const relation = tempoRelation(sessionBpm, sampleBpm);
      const discount = provenance === 'inferred' ? NAME_DISCOUNT : 0;
      if (relation.kind === 'match') reasons.push({ text: `tempo ${sampleBpm} matches`, provenance, source, points: 25 - discount, fact: 'tempo' });
      else if (relation.kind === 'half') reasons.push({ text: `tempo ${sampleBpm} matches at half time`, provenance, source, points: 18 - discount, fact: 'tempo' });
      else if (relation.kind === 'double') reasons.push({ text: `tempo ${sampleBpm} matches at double time`, provenance, source, points: 18 - discount, fact: 'tempo' });
      else return 'clash';
    }
  }

  const score = reasons.reduce((sum, reason) => sum + reason.points, 0);
  if (score <= 0) return null;
  return { id: file.id, filePath: file.file_path, fileName: file.file_name, score,
    role: instrumentRoles.length ? instrumentRoles.join(' ') : null, reasons };
}

function sessionFact<T>(field: ManifestField<T>): { value: T; provenance: Provenance } | null {
  return field.status === 'unavailable' ? null : { value: field.value, provenance: field.status };
}

/**
 * Ranks library samples for the session. Stable: equal scores order by file
 * name, then path, so the same library always gives the same list.
 */
export function scoutSamples(context: SessionContext, library: LibraryFile[], limit = DEFAULT_SAMPLE_LIMIT): ScoutResult {
  const cap = Math.max(1, Math.min(MAX_SAMPLE_LIMIT, Math.floor(limit)));
  const notes: string[] = [];
  const bpm = sessionFact(context.tempoBpm);
  const keyFact = sessionFact(context.key);
  const sessionKey = keyFact ? normalizeKey(keyFact.value) : null;
  if (!bpm) notes.push(`Session tempo unavailable: ${(context.tempoBpm as { reason: string }).reason}`);
  if (!keyFact) notes.push(`Session key unavailable: ${(context.key as { reason: string }).reason}`);
  else if (!sessionKey) notes.push(`Session key “${keyFact.value}” is not a key Wavi can compare.`);
  if (!bpm && !sessionKey) notes.push('Ranked by role only.');
  const gaps = sessionGaps(context);
  const checksums = new Set(context.inProject.checksums);
  const names = new Set(context.inProject.fileNames.map(name => name.toLowerCase()));
  const pool = library.filter(file => isLibrarySample(file) && file.project_id !== context.projectId
    && !(file.checksum && checksums.has(file.checksum)) && !names.has(file.file_name.toLowerCase()));
  const scored = pool.map(file => scoreFile(file, context, sessionKey, bpm?.value ?? null,
    { key: sessionKey ? keyFact!.provenance : null, bpm: bpm?.provenance ?? null }, gaps));
  const candidates = scored
    .filter((candidate): candidate is SampleCandidate => candidate !== null && candidate !== 'clash')
    .sort((a, b) => b.score - a.score || a.fileName.localeCompare(b.fileName) || a.filePath.localeCompare(b.filePath) || a.id.localeCompare(b.id));
  // The same sample indexed twice (a copy in two folders) is one suggestion.
  const checksumById = new Map(pool.map(row => [row.id, row.checksum]));
  const seen = new Set<string>();
  const unique = candidates.filter(candidate => {
    const identity = checksumById.get(candidate.id) ?? candidate.filePath;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
  return { candidates: unique.slice(0, cap), notes, gaps, considered: pool.length, clashing: scored.filter(entry => entry === 'clash').length };
}

// ── Receipt text ───────────────────────────────────────────────────────────

export function describeReason(reason: SampleReason): string {
  return `${reason.text} (${reason.provenance}: ${reason.source})`;
}

/** One evidence line per candidate: path, score, and each reason with its provenance. */
export function candidateEvidence(candidate: SampleCandidate): string {
  return `${candidate.filePath} | score ${candidate.score} | ${candidate.reasons.map(describeReason).join('; ')}`;
}

function describeSessionFact(label: string, field: ManifestField<number> | ManifestField<string>, unit = ''): string | null {
  if (field.status === 'unavailable') return null;
  return `${label} ${field.value}${unit}, ${field.status}`;
}

export function scoutSummary(projectName: string, context: SessionContext, result: ScoutResult): string {
  const facts = [describeSessionFact('tempo', context.tempoBpm, ' BPM'), describeSessionFact('key', context.key)].filter(Boolean);
  const noun = (count: number) => `${context.requestedRole ? `${context.requestedRole} ` : ''}${count === 1 ? 'sample' : 'samples'}`;
  const target = noun(2);
  const count = result.candidates.length;
  const head = count
    ? `${count} ${noun(count)} from your library ${count === 1 ? 'fits' : 'fit'} ${projectName}${facts.length ? ` (${facts.join('; ')})` : ''}: ${result.candidates.map(candidate => candidate.fileName).join(', ')}.`
    : `No ${target} in your library fit ${projectName}.`;
  const clashText = result.clashing
    ? ` ${result.clashing} more ${result.clashing === 1 ? 'matches the role but clashes' : 'match the role but clash'} with the session key or tempo.` : '';
  const gapText = !context.requestedRole && result.gaps.length ? ` ${result.gaps.map(gap => gap.text).join(' ')}` : '';
  return `${head}${clashText}${result.notes.length ? ` ${result.notes.join(' ')}` : ''}${gapText} Files already in this project are left out. Nothing was downloaded or generated.`;
}

// ── Proactive suggestion ───────────────────────────────────────────────────

const FAMILY_REQUEST: Record<RoleFamily, { role: string; command: string; label: string }> = {
  drums: { role: 'drums', command: 'Find drums that fit', label: 'drums' },
  bass: { role: 'bass', command: 'Find bass that fits', label: 'bass' },
  vocals: { role: 'vocals', command: 'Find vocals that fit', label: 'vocals' },
  melodic: { role: 'melodic', command: 'Find melodic samples that fit', label: 'melodic parts' },
};
/** A strong match: the role plus a key or tempo fit, not a name alone. */
const STRONG_MATCH = 45;

/**
 * At most one quiet suggestion for the composer, or null. Only when the
 * project's track names clearly show a missing part and the library has a
 * strong match for it. Never runs anything: the command fills the input.
 */
export function proactiveSampleSuggestion(context: SessionContext, library: LibraryFile[]): { text: string; command: string } | null {
  const gap = sessionGaps(context).find(candidate => candidate.certain);
  if (!gap) return null;
  const request = FAMILY_REQUEST[gap.family];
  const best = scoutSamples({ ...context, requestedRole: request.role }, library, 1).candidates[0];
  if (!best || best.score < STRONG_MATCH || !best.reasons.some(reason => /key|tempo/.test(reason.text) && reason.points > 0)) return null;
  const why = best.reasons.filter(reason => reason.points > 0 && /key|tempo/.test(reason.text)).map(reason => reason.text).join(', ');
  return { text: `No ${request.label} yet. ${best.fileName} in your library fits: ${why}.`, command: request.command };
}
