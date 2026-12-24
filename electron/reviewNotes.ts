import { parseActionProposal, type ActionProposalV1 } from './brain/actionSchema';

export interface ReviewNote {
  commentId: string;
  author: string;
  text: string;
  timestampSeconds: number;
  createdAt?: string;
  /**
   * Optional and only kept when the server sends a boolean: whether the note was marked resolved,
   * and whether the signed-in account wrote it. Note Insight (collabNotes/noteInsight.ts) uses them
   * to stay quiet about resolved notes and the producer's own notes. Absent means unknown.
   */
  resolved?: boolean;
  authorIsViewer?: boolean;
}

export interface ReviewVersion {
  versionId: string;
  versionNumber: number;
  notes: ReviewNote[];
}

type SourceVersion = ReviewVersion & { playerUrl: string | null; publishedAt?: string };
export type ReviewNotesResult<V = ReviewVersion> =
  | { status: 'ok'; versions: V[] }
  | { status: 'unavailable' | 'denied' | 'not_found' };

export interface ReviewNotesSource {
  list(cloudProjectId: string, token: string): Promise<ReviewNotesResult<SourceVersion>>;
}

export type NavigateToCommentResult = {
  status: 'opened_player' | 'seek_verified' | 'ambiguous' | 'not_found' | 'denied' | 'unavailable';
  target?: 'player' | 'fl_studio' | 'ableton';
  note?: ReviewNote & { projectId: string; versionId: string };
  warning?: 'Set changed since this mix';
  reason?: string;
};

export type PlayLatestMixResult =
  | { status: 'opened_player'; target: 'player'; version: { projectId: string; versionId: string; versionNumber: number } }
  | { status: 'not_found' | 'denied' | 'unavailable' | 'ambiguous'; reason?: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const isDate = (v: unknown): v is string => isText(v) && Number.isFinite(Date.parse(v));

function parseVersions(payload: unknown): SourceVersion[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.versions)) return null;
  const versions: SourceVersion[] = [];
  const versionIds = new Set<string>();
  const commentIds = new Set<string>();
  for (const version of payload.versions) {
    if (!isRecord(version) || !isText(version.versionId) || versionIds.has(version.versionId) ||
        typeof version.versionNumber !== 'number' || !Number.isSafeInteger(version.versionNumber) ||
        version.versionNumber < 1 || (version.playerUrl !== null && !isText(version.playerUrl)) ||
        !Array.isArray(version.notes)) return null;
    const notes: ReviewNote[] = [];
    for (const note of version.notes) {
      if (!isRecord(note) || !isText(note.commentId) || commentIds.has(note.commentId) ||
          !isText(note.author) || !isText(note.text) || typeof note.timestampSeconds !== 'number' ||
          !Number.isFinite(note.timestampSeconds) || note.timestampSeconds < 0) return null;
      commentIds.add(note.commentId);
      notes.push({ commentId: note.commentId, author: note.author, text: note.text, timestampSeconds: note.timestampSeconds,
        ...(isDate(note.createdAt) ? { createdAt: note.createdAt } : {}),
        // A value that is not a boolean is not evidence either way, so it is dropped rather than refusing the payload.
        ...(typeof note.resolved === 'boolean' ? { resolved: note.resolved } : {}),
        ...(typeof note.authorIsViewer === 'boolean' ? { authorIsViewer: note.authorIsViewer } : {}) });
    }
    versionIds.add(version.versionId);
    versions.push({ versionId: version.versionId, versionNumber: version.versionNumber, playerUrl: version.playerUrl, notes,
      ...(isDate(version.publishedAt) ? { publishedAt: version.publishedAt } : {}) });
  }
  return versions;
}

export function createDesktopReviewNotesSource(apiBase: string, fetcher = fetch): ReviewNotesSource {
  return {
    async list(cloudProjectId, token) {
      try {
        const response = await fetcher(`${apiBase}/desktop/projects/${encodeURIComponent(cloudProjectId)}/review-notes`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(8_000),
          redirect: 'error',
        });
        if (response.status === 401 || response.status === 403) return { status: 'denied' };
        if (!response.ok) return { status: 'unavailable' };
        const versions = parseVersions(await response.json());
        return versions ? { status: 'ok', versions } : { status: 'unavailable' };
      } catch {
        return { status: 'unavailable' };
      }
    },
  };
}

const NOTE_COMMAND = /^(?:please\s+)?(?:take me to|go to|jump to|open)\s+(?:the\s+)?(?:(.+?)\s+)?(?:note|comment)(?:\s+from\s+([^!?]+?))?(?:\s+about\s+([^.!?]+))?[.!?]*$/iu;
const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const normalizedName = (name: string) => name.trim().toLowerCase().replace(/\s+/gu, ' ').replace(/’/gu, "'");

export function typedCommentAction(text: string, projectId: string | null): ActionProposalV1 | null {
  if (!parseNoteSelector(text)) return null;
  return { version: 1, tool: 'navigate_to_comment', arguments: { projectId, query: text.trim() } };
}

function parseNoteSelector(query: string) {
  const match = NOTE_COMMAND.exec(query.trim());
  if (!match) return null;
  const [, prefix = '', from = '', about = ''] = match;
  const possessive = /^(.+?)['’]s(?:\s+(.+))?$/iu.exec(prefix);
  const author = normalizedName([possessive?.[1], from].filter(Boolean).join(' '));
  const qualifier = (possessive ? possessive[2] ?? '' : prefix).trim();
  const ordinal = /^(?:latest|last|newest|most\s+recent)(?=\s|$)/iu;
  const latest = ordinal.test(qualifier);
  const topic = [qualifier.replace(ordinal, ''), about].flatMap(value => searchTerms(value));
  return author.length || topic.length || latest ? { author, topic, latest } : null;
}

function matchesNoteTopic(note: ReviewNote, topic: string[]) {
  const text = searchTerms(note.text, true);
  return topic.every(word => text.includes(word));
}

const searchStopwords = new Set(['a', 'an', 'the', 'about', 'on', 'for']);
const musicalKey = /(?<![\p{L}\p{N}])([a-g][#♯b♭]?)\s+(major|minor)(?![\p{L}\p{N}])/giu;

function searchTerms(value: string, includeKeyWords = false) {
  const keys: string[] = [];
  const text = value.replace(musicalKey, (phrase: string, root: string, mode: string, offset: number) => {
    if (root === 'a' && /^\s+\p{L}/u.test(value.slice(offset + phrase.length))) return phrase;
    keys.push(`${root.toLowerCase().replace('♯', '#').replace('♭', 'b')} ${mode.toLowerCase()}`);
    return includeKeyWords ? phrase : ' ';
  });
  return [...keys, ...words(text.replace(/['’]s\b/giu, '')).filter(word => !searchStopwords.has(word))];
}

function authorizedPlayerUrl(playerUrl: string | null, webBase: string, seconds?: number): string | null {
  if (!playerUrl) return null;
  try {
    const base = new URL(webBase);
    const url = new URL(playerUrl, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== base.origin ||
        url.username || url.password || !/^\/project-link\/[A-Za-z0-9_-]+$/.test(url.pathname)) return null;
    url.search = '';
    url.hash = '';
    if (seconds !== undefined) url.searchParams.set('t', String(seconds));
    return url.href;
  } catch { return null; }
}

export function createReviewNotesService(deps: {
  source: ReviewNotesSource;
  webBase: string;
  getCloudProjectId(projectId: string): string | null;
  getToken(): string | null;
  generation(): number;
  openExternal(url: string): Promise<void>;
  seekAbleton?(projectId: string, seconds: number, current: () => boolean): Promise<{ modifiedAtMs: number | null } | null>;
  seekFl?(note: { projectId: string; versionId: string; seconds: number }, current: () => boolean): Promise<boolean>;
}) {
  async function list(projectId: unknown) {
    const token = deps.getToken();
    const generation = deps.generation();
    const current = () => deps.getToken() === token && deps.generation() === generation;
    let result: ReviewNotesResult<SourceVersion>;
    const cloudProjectId = token && isText(projectId) && projectId.length <= 128 ? deps.getCloudProjectId(projectId) : null;
    if (!token) result = { status: 'denied' };
    else if (!cloudProjectId) result = { status: 'not_found' };
    else result = await deps.source.list(cloudProjectId, token);
    return { result, current };
  }

  async function openPlayer(playerUrl: string | null, current: () => boolean, position?: number) {
    const url = authorizedPlayerUrl(playerUrl, deps.webBase, position);
    if (!url) return { status: 'unavailable' as const, reason: 'No authorized version player.' };
    try {
      await deps.openExternal(url);
      return current() ? { status: 'opened_player' as const, target: 'player' as const }
        : { status: 'denied' as const, reason: 'The Studio session changed.' };
    } catch {
      return current() ? { status: 'unavailable' as const, reason: 'Could not open the version player.' } : { status: 'denied' as const };
    }
  }

  return {
    /**
     * Published notes for a project, read-only. Player URLs stay inside this service;
     * callers get authors, text, timestamps and version numbers only.
     */
    async publishedNotes(projectId: string): Promise<ReviewVersion[] | { status: 'denied' | 'unavailable' | 'not_found'; reason: string }> {
      const { result, current } = await list(projectId);
      if (!current()) return { status: 'denied', reason: 'The Studio session changed.' };
      if (result.status !== 'ok') {
        return { status: result.status, reason: result.status === 'denied' ? 'Sign in to read published review notes.'
          : result.status === 'not_found' ? 'This project has no published versions.' : 'Published review notes are unavailable right now.' };
      }
      return result.versions.map(({ versionId, versionNumber, notes }) => ({ versionId, versionNumber, notes }));
    },
    async playSection(projectId: string, position: string, pinnedVersionId?: string): Promise<PlayLatestMixResult> {
      const timestamp = /^(\d{1,3}):([0-5]\d)$/.exec(position);
      if (!timestamp) return { status: 'denied', reason: 'Provide a timestamp in minutes:seconds.' };
      const { result, current } = await list(projectId);
      if (!current()) return { status: 'denied', reason: 'The Studio session changed.' };
      if (result.status !== 'ok') return { status: result.status };
      const latest = Math.max(...result.versions.map(version => version.versionNumber));
      const candidates = result.versions.filter(version => pinnedVersionId ? version.versionId === pinnedVersionId : version.versionNumber === latest);
      if (!candidates.length) return { status: 'not_found', reason: 'No matching published version was found.' };
      if (candidates.length !== 1) return { status: 'ambiguous', reason: 'Choose a published version for this timestamp.' };
      const [{ playerUrl, versionId, versionNumber }] = candidates;
      const opened = await openPlayer(playerUrl, current, Number(timestamp[1]) * 60 + Number(timestamp[2]));
      return opened.status === 'opened_player' ? { ...opened, version: { projectId, versionId, versionNumber } } : opened;
    },
    async listNotes(projectId: unknown): Promise<ReviewNotesResult> {
      const { result, current } = await list(projectId);
      if (!current()) return { status: 'denied' };
      return result.status === 'ok'
        ? { status: 'ok', versions: result.versions.map(({ versionId, versionNumber, notes }) => ({ versionId, versionNumber, notes })) }
        : result;
    },
    async playLatestMix(input: unknown): Promise<PlayLatestMixResult> {
      const proposal = parseActionProposal(input);
      if (!proposal.ok || proposal.value.tool !== 'play_latest_mix') {
        return { status: 'denied', reason: 'Unsupported action.' };
      }
      const { projectId, ...extra } = proposal.value.arguments;
      if (!isText(projectId) || projectId.length > 128 || Object.keys(extra).length) {
        return { status: 'denied', reason: 'Provide only a Studio project ID.' };
      }
      const { result, current } = await list(projectId);
      if (!current()) return { status: 'denied', reason: 'The Studio session changed.' };
      if (result.status !== 'ok') return { status: result.status };
      if (!result.versions.length) return { status: 'not_found' };
      const latestNumber = result.versions.reduce((max, version) => Math.max(max, version.versionNumber), 0);
      const latest = result.versions.filter(version => version.versionNumber === latestNumber);
      if (latest.length !== 1) return { status: 'ambiguous', reason: 'More than one version is marked latest.' };
      const [{ playerUrl, versionId, versionNumber }] = latest;
      const url = authorizedPlayerUrl(playerUrl, deps.webBase);
      if (!url) return { status: 'unavailable', reason: 'The latest published version has no authorized player.' };
      try {
        await deps.openExternal(url);
        return current()
          ? { status: 'opened_player', target: 'player', version: { projectId, versionId, versionNumber } }
          : { status: 'denied', reason: 'The Studio session changed.' };
      } catch {
        return current() ? { status: 'unavailable', reason: 'Could not open the version player.' } : { status: 'denied' };
      }
    },
    async execute(input: unknown, requireUniqueAuthor = false, authorized = () => true): Promise<NavigateToCommentResult> {
      const proposal = parseActionProposal(input);
      if (!proposal.ok || proposal.value.tool !== 'navigate_to_comment') {
        return { status: 'denied', reason: 'Unsupported action.' };
      }
      const { projectId, versionId, query, commentId, author, ...extra } = proposal.value.arguments;
      if (!isText(projectId) || projectId.length > 128) {
        return { status: 'denied', reason: 'Select the Studio project first.' };
      }
      const byId = author === undefined && query === undefined && isText(commentId) && commentId.length <= 128;
      const preferred = requireUniqueAuthor && isText(commentId) && commentId.length <= 128 ? commentId : undefined;
      const byAuthor = query === undefined && (commentId === undefined || preferred !== undefined) && isText(author) && author.length <= 128;
      const selector = author === undefined && commentId === undefined && isText(query) && query.length <= 500
        ? parseNoteSelector(query) : null;
      if (Object.keys(extra).length || (versionId !== undefined && (!isText(versionId) || versionId.length > 128)) ||
          (!byId && !byAuthor && !selector)) {
        return { status: 'denied', reason: 'Provide one note command, comment ID, or author.' };
      }
      const { result, current: accountCurrent } = await list(projectId);
      const current = () => accountCurrent() && authorized();
      if (!current()) return { status: 'denied', reason: 'The Studio session changed.' };
      if (result.status !== 'ok') return { status: result.status };
      const candidates = result.versions.filter(version => versionId === undefined || version.versionId === versionId)
        .flatMap(version => version.notes.map(note => ({ note, version })));
      const name = byAuthor ? normalizedName(author) : selector?.author ?? '';
      let matches = byId ? candidates.filter(({ note }) => note.commentId === commentId) : candidates;
      if (name) {
        const displayName = (note: ReviewNote) => normalizedName(note.author);
        const exact = matches.filter(({ note }) => displayName(note) === name);
        matches = exact.length && !(byAuthor && requireUniqueAuthor && !/\s/u.test(name))
          ? exact
          : matches.filter(({ note }) => displayName(note) === name || displayName(note).startsWith(`${name} `));
        if (new Set(matches.map(({ note }) => displayName(note))).size > 1) {
          return { status: 'ambiguous', reason: 'More than one author matches. Provide the full display name.' };
        }
      }
      if (selector?.topic.length) matches = matches.filter(({ note }) => matchesNoteTopic(note, selector.topic));
      if (byAuthor && preferred) matches = matches.filter(({ note }) => note.commentId === preferred);
      if (matches.length === 0) return { status: 'not_found' };
      if ((byAuthor || selector?.latest) && matches.length > 1 && !requireUniqueAuthor) {
        const dates = matches.map(({ note }) => Date.parse(note.createdAt ?? ''));
        if (!dates.every(Number.isFinite)) {
          return { status: 'unavailable', reason: 'Review notes do not include enough posting timestamps to identify the latest one.' };
        }
        const latest = Math.max(...dates);
        matches = matches.filter((_entry, index) => dates[index] === latest);
      }
      if (matches.length > 1) return { status: 'ambiguous', reason: requireUniqueAuthor
        ? 'More than one note matched. Open the intended note first, then say “Play this section.”'
        : 'More than one review note matched.' };
      const [{ note, version }] = matches;
      const resolved = { ...note, projectId, versionId: version.versionId };
      if (deps.seekFl) {
        const verified = await deps.seekFl({ projectId, versionId: version.versionId, seconds: note.timestampSeconds }, current);
        if (!accountCurrent()) return { status: 'denied', reason: 'The Studio session changed.' };
        if (verified) return { status: 'seek_verified', target: 'fl_studio', note: resolved };
        if (!current()) return { status: 'denied', reason: 'The Studio session changed.' };
      }
      if (deps.seekAbleton) {
        const verified = await deps.seekAbleton(projectId, note.timestampSeconds, current);
        if (!accountCurrent()) return { status: 'denied', reason: 'The Studio session changed.' };
        if (verified) {
          const mixTimestamp = Date.parse(version.publishedAt ?? note.createdAt ?? '');
          return {
            status: 'seek_verified', target: 'ableton', note: resolved,
            ...(verified.modifiedAtMs !== null && verified.modifiedAtMs > mixTimestamp
              ? { warning: 'Set changed since this mix' as const } : {}),
          };
        }
      }
      if (!current()) return { status: 'denied', reason: 'The Studio session changed.' };
      const opened = await openPlayer(version.playerUrl, accountCurrent, note.timestampSeconds);
      return opened.status === 'denied' ? opened : { ...opened, note: resolved };
    },
  };
}

export function formatPlayLatestMix(result: PlayLatestMixResult): string {
  if (result.status === 'opened_player') return `Opened the Wavi player for published mix v${result.version.versionNumber}.`;
  if (result.reason) return result.reason;
  if (result.status === 'not_found') return 'No published mix was found for this project.';
  if (result.status === 'denied') return 'Studio does not have access to the published mix.';
  return 'The latest published mix is unavailable.';
}

export function formatNavigateToComment(result: NavigateToCommentResult): string {
  const { note } = result;
  if (result.status === 'seek_verified' && (result.target === 'ableton' || result.target === 'fl_studio') && note) {
    const daw = result.target === 'fl_studio' ? 'FL Studio' : 'Ableton Live';
    const playback = `Started playback in ${daw} at ${note.timestampSeconds}s for ${note.author}'s note: “${note.text}”`;
    return result.warning ? `${result.warning}. ${playback}` : playback;
  }
  if (result.status === 'opened_player' && note) {
    return `Opened the versioned Wavi player with a ${note.timestampSeconds}s timestamp for ${note.author}'s note: “${note.text}”`;
  }
  if (result.reason) return result.reason;
  if (result.status === 'not_found') return 'No matching review note was found in this project.';
  if (result.status === 'denied') return 'Studio does not have access to these review notes.';
  return 'Review note navigation is unavailable.';
}
