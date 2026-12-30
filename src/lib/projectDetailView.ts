/**
 * Pure presentation logic for Project Detail — kept out of the component so
 * it is unit-testable under node vitest (no renderer test environment).
 */

import { hasExplicitBounceName } from '../../electron/projectAssociation/namingParser';

export function rosterProjectId(project: Pick<import('../types').Project, 'cloud_id' | 'sync_status'>) {
  const id = project.cloud_id;
  return project.sync_status === 'synced' && id && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ? id : null;
}

export interface DetailFile {
  id: string;
  file_name: string;
  file_path: string;
  file_type?: string;
  file_size: number;
  sync_status: string;
  cloud_asset_id?: string | null;
  cloud_url?: string | null;
  checksum?: string | null;
  classifier_role?: string | null;
  role?: string | null;
  modified_at?: string | null;
  local_status?: string | null;
  bpm?: number | null;
  key_note?: string | null;
}

export function projectStudioFacts(files: DetailFile[], versions: Array<{
  version_type?: string | null; confirmed?: number | boolean | null;
  cloud_version_id?: string | null; version_number?: number | null; label?: string | null;
}>, session?: { bpm: number | null; key: string | null } | null, projectRoot?: string) {
  const candidates = [pickLatestBounce(files, projectRoot), ...files].filter((file): file is DetailFile => Boolean(file && file.local_status !== 'missing'));
  const synced = versions.find(version => version.version_type === 'project' && Boolean(version.confirmed || version.cloud_version_id));
  const bpm = session?.bpm ?? candidates.find(file => file.bpm != null && file.bpm > 0)?.bpm ?? null;
  const key = session?.key ?? candidates.find(file => file.key_note)?.key_note ?? null;
  return {
    bpm, key,
    bpmEstimated: bpm !== null && session?.bpm == null,
    keyEstimated: key !== null && session?.key == null,
    syncedVersion: synced ? (synced.label || (synced.version_number ? `v${synced.version_number}` : 'Synced')) : null,
    artwork: candidates.find(file => deriveRole(file, projectRoot) === 'artwork') ?? null,
  };
}

export const ROLE_ORDER = ['project', 'audio', 'stem', 'sample', 'midi', 'artwork', 'document', 'archive', 'missing', 'other'];

export const ROLE_LABELS: Record<string, string> = {
  project: 'DAW Project Files',
  audio: 'Audio',
  stem: 'Stems',
  sample: 'Samples',
  midi: 'MIDI',
  artwork: 'Artwork',
  document: 'Documents',
  archive: 'Archives',
  missing: 'Missing Files',
  other: 'Other Files',
};

const PROJECT_EXTS = ['.als', '.ptx', '.flp', '.logic', '.logicx', '.nproject', '.cpr', '.rpp'];
const AUDIO_EXTS = ['.wav', '.mp3', '.aiff', '.aif', '.flac', '.m4a', '.ogg', '.aac'];

function isBounceRole(role: string) {
  return role === 'master' || role === 'mix' || role === 'bounce';
}

function isInProjectStems(filePath: string, projectRoot?: string) {
  if (!projectRoot) return false;
  const prefix = projectRoot.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
  const normalizedPath = filePath.replace(/\\/g, '/');
  if (!normalizedPath.startsWith(prefix)) return false;
  const folders = normalizedPath.slice(prefix.length).split('/').slice(0, -1);
  return !folders.includes('..') && folders.some(folder => /^stems?$/i.test(folder));
}

export function deriveRole(file: DetailFile, projectRoot?: string): string {
  const ext = '.' + (file.file_name.split('.').pop()?.toLowerCase() ?? '');
  if (file.local_status === 'missing') return 'missing';
  if (PROJECT_EXTS.includes(ext)) return 'project';
  const cr = file.classifier_role ?? file.role ?? 'misc';
  if (AUDIO_EXTS.includes(ext) && isInProjectStems(file.file_path, projectRoot)) {
    return hasExplicitBounceName(file.file_name) ? 'audio' : 'stem';
  }
  if (cr === 'stem') return 'stem';
  if (cr === 'sample') return 'sample';
  if (AUDIO_EXTS.includes(ext)) return 'audio';
  if (ext === '.mid' || ext === '.midi') return 'midi';
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'].includes(ext)) return 'artwork';
  if (['.pdf', '.txt', '.md', '.docx', '.rtf'].includes(ext)) return 'document';
  if (['.zip', '.rar', '.tar', '.gz'].includes(ext)) return 'archive';
  return 'other';
}

export function groupFilesByRole(files: DetailFile[], projectRoot?: string): Array<{ role: string; files: DetailFile[] }> {
  const groups: Record<string, DetailFile[]> = {};
  for (const f of files) {
    const role = deriveRole(f, projectRoot);
    (groups[role] ??= []).push(f);
  }
  return ROLE_ORDER.filter((r) => groups[r]?.length).map((r) => ({ role: r, files: groups[r] }));
}

/**
 * Picks the best playable bounce for the hero player: prefer explicit
 * master/mix/bounce roles, then any present audio file; newest wins within a
 * tier. Missing-on-disk files are never playable.
 */
export function pickLatestBounce(files: DetailFile[], projectRoot?: string): DetailFile | null {
  const present = files.filter(
    (f) => f.local_status !== 'missing' && AUDIO_EXTS.includes('.' + (f.file_name.split('.').pop()?.toLowerCase() ?? '')),
  );
  if (present.length === 0) return null;
  const tier = (f: DetailFile) => {
    const r = f.classifier_role ?? f.role ?? '';
    if (deriveRole(f, projectRoot) === 'stem') return 2; // stems are the least representative single file
    if (isBounceRole(r) || (isInProjectStems(f.file_path, projectRoot) && hasExplicitBounceName(f.file_name))) return 0;
    return 1;
  };
  return [...present].sort((a, b) => {
    const t = tier(a) - tier(b);
    if (t !== 0) return t;
    return new Date(b.modified_at ?? 0).getTime() - new Date(a.modified_at ?? 0).getTime();
  })[0];
}

/** Options for a new Listen Link, converted from the UI's expiry choices. */
export function expiryToIso(choice: 'never' | '24h' | '7d' | '30d', now: Date = new Date()): string | undefined {
  if (choice === 'never') return undefined;
  const ms = { '24h': 86_400_000, '7d': 604_800_000, '30d': 2_592_000_000 }[choice];
  return new Date(now.getTime() + ms).toISOString();
}

/** Best shareable synced audio asset for a Listen Link (mirrors Dashboard's legacy picker). */
export function pickShareAsset(files: DetailFile[]): DetailFile | null {
  const synced = files.filter((f) => f.sync_status === 'synced' && (f.cloud_url || f.cloud_asset_id));
  return (
    synced.find((f) => f.role === 'master' || f.role === 'mix') ??
    synced.find((f) => ['wav', 'mp3', 'flac', 'aiff', 'aif'].includes(f.file_type ?? '')) ??
    synced[0] ??
    null
  );
}

/**
 * Opaque media URL for secure local bounce playback (WS-005). Contains only
 * ids — never a filesystem path — and is resolved by the main-process
 * wavi-media:// handler through trusted local state. Returns null when the ids
 * are missing or structurally unsafe, so the caller can avoid ever setting an
 * empty or file:// audio src.
 *
 * Must stay in sync with the parser in electron/mediaProtocol.ts.
 */
const SAFE_MEDIA_ID = /^[A-Za-z0-9_-]+$/;
export function buildBounceMediaUrl(projectId: string | undefined, file: DetailFile | null): string | null {
  if (!file || !projectId) return null;
  if (!SAFE_MEDIA_ID.test(projectId) || !SAFE_MEDIA_ID.test(file.id)) return null;
  if (file.local_status === 'missing') return null;
  return `wavi-media://asset/${projectId}/${file.id}`;
}

export function playOverviewAudio(audio: Pick<HTMLAudioElement, 'ended' | 'currentTime' | 'src' | 'play'>, adopted: boolean) {
  // The opaque URL survives atomic replacements. Refresh a fresh audition even
  // before the watcher delivers the new checksum, but preserve pause/resume.
  if (adopted && (audio.ended || audio.currentTime === 0)) {
    const url = new URL(audio.src);
    url.searchParams.set('audition', crypto.randomUUID());
    audio.src = url.href;
  }
  return audio.play();
}

export function listComparisonBounces(projectId: string, files: DetailFile[], versions: Array<{
  file_path?: string;
  checksum?: string | null;
  label?: string | null;
  version_type?: string;
}>, projectRoot?: string) {
  const candidates = files.filter(file =>
    deriveRole(file, projectRoot) === 'audio' && (!file.local_status || file.local_status === 'present'));
  const latest = pickLatestBounce(candidates, projectRoot);
  const ordered = latest ? [latest, ...candidates.filter(file => file !== latest)] : [];
  const seen = new Set<string>();
  return ordered.flatMap(file => {
    const url = buildBounceMediaUrl(projectId, file);
    if (!url || seen.has(url) || seen.has(file.file_path)) return [];
    seen.add(url);
    seen.add(file.file_path);
    const version = file.checksum && versions.find(row => row.version_type === 'bounce'
      && row.file_path === file.file_path && row.checksum === file.checksum);
    return [{ id: file.id, label: file.file_name, sublabel: (version && version.label) || undefined, url }];
  });
}

export interface ProjectSummary {
  hasNativeProject: boolean;
  hasBounce: boolean;
  stemCount: number;
  midiCount: number;
  artworkCount: number;
  totalFiles: number;
  missingCount: number;
  syncedCount: number;
  totalSize: number;
  /** 0–100: share of files present on disk AND synced to cloud. */
  packageCompleteness: number;
}

/**
 * Pure Project-Detail summary (execution plan §6.2). Derives the at-a-glance
 * package facts from the file list — no I/O — so it is unit-testable and the
 * component stays declarative. Roles come from the same deriveRole used by the
 * grouped view, so counts and groups never disagree.
 */
export function deriveProjectSummary(files: DetailFile[], projectRoot?: string): ProjectSummary {
  let stemCount = 0, midiCount = 0, artworkCount = 0, missingCount = 0, syncedCount = 0, totalSize = 0;
  let hasNativeProject = false;
  const bounce = pickLatestBounce(files, projectRoot);

  for (const f of files) {
    const role = deriveRole(f, projectRoot);
    if (role === 'project') hasNativeProject = true;
    else if (role === 'stem') stemCount++;
    else if (role === 'midi') midiCount++;
    else if (role === 'artwork') artworkCount++;
    if (f.local_status === 'missing') missingCount++;
    if (f.sync_status === 'synced') syncedCount++;
    totalSize += f.file_size ?? 0;
  }

  const totalFiles = files.length;
  // Complete = present on disk (not missing) and synced. Empty project → 0.
  const completeFiles = files.filter((f) => f.local_status !== 'missing' && f.sync_status === 'synced').length;
  const packageCompleteness = totalFiles === 0 ? 0 : Math.round((completeFiles / totalFiles) * 100);

  return {
    hasNativeProject,
    hasBounce: bounce !== null,
    stemCount,
    midiCount,
    artworkCount,
    totalFiles,
    missingCount,
    syncedCount,
    totalSize,
    packageCompleteness,
  };
}

export interface NextAction { text: string; tone: 'warn' | 'info' | 'ok'; }

/**
 * The single most useful next step for a project, from present data only
 * (no fabrication). Pure + unit-testable. Precedence: missing files → sync →
 * publish → share → done.
 */
export function deriveNextAction(opts: {
  missingCount: number;
  cloudReady: boolean;
  versionCount: number;
  activeLinkCount: number;
}): NextAction {
  const { missingCount, cloudReady, versionCount, activeLinkCount } = opts;
  if (missingCount > 0) return { text: `${missingCount} file${missingCount !== 1 ? 's' : ''} missing on disk — reconnect them before sharing.`, tone: 'warn' };
  if (!cloudReady) return { text: 'Sync this project so it can be published and shared.', tone: 'info' };
  if (versionCount === 0) return { text: 'Publish a version to create a shareable, restorable snapshot.', tone: 'info' };
  if (activeLinkCount === 0) return { text: 'Ready to share — create a Project Link.', tone: 'ok' };
  return { text: 'Up to date and shared.', tone: 'ok' };
}

/** Human-readable byte size for the summary strip. */
export function formatFileSize(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const n = bytes / Math.pow(1024, i);
  return `${i === 0 ? n : n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

export function versionReturnAccess(projectId: string, result: {
  ok?: boolean;
  reason?: string;
  collaborators?: Pick<import('./api').SafeCollaborator, 'projectId' | 'role' | 'state'>[];
} | null) {
  // Roster lookup hides other users' projects with 404. Their queue is independently scoped on the server.
  if (!result?.ok) return result?.reason === 'not-found' ? 'contributor' : 'unavailable';
  return result.collaborators?.some(row =>
    row.projectId === projectId && row.role === 'owner' && row.state === 'active'
  ) ? 'owner' : 'unavailable';
}

type VersionRow = { id: string; parent_version_id?: string | null; version_type?: string; label?: string };

export function versionParentLabel(version: VersionRow, history: VersionRow[]): string | null {
  const parentId = version.parent_version_id;
  if (!parentId || parentId === version.id || version.version_type === 'bounce') return null;
  const matches = history.filter(row => row.id === parentId);
  return matches.length === 1 && matches[0].version_type !== 'bounce' ? matches[0].label ?? null : null;
}

// Cloud snapshots are display-only: never manufacture a local file or a bounce.
export function mergeVersionHistory(local: (VersionRow & { cloud_version_id?: string | null })[], rows: unknown[]) {
  const published = new Map<string, VersionRow & { created_at?: string; file_size?: number }>();
  const ambiguous = new Set<string>();
  for (const value of rows) {
    if (!value || typeof value !== 'object') continue;
    const row = value as Record<string, unknown>;
    const id = row.id;
    if (typeof id !== 'string' || !id || row.version_type === 'bounce' ||
        typeof row.version_number !== 'number' || !Number.isSafeInteger(row.version_number) || row.version_number < 1) continue;
    if (published.has(id)) ambiguous.add(id);
    published.set(id, {
      id, label: `v${row.version_number}`, version_type: 'project',
      parent_version_id: typeof row.parent_version_id === 'string' ? row.parent_version_id : null,
      created_at: typeof row.synced_at === 'string' ? row.synced_at : undefined,
      file_size: typeof row.file_size === 'number' ? row.file_size : undefined,
    });
  }
  const remaining = local.filter(row => {
    const id = row.cloud_version_id || row.id;
    if (row.version_type === 'bounce') {
      published.delete(id);
      return true;
    }
    return !published.has(id);
  });
  for (const row of published.values()) {
    const parent = row.parent_version_id;
    if (!parent || ambiguous.has(row.id) || ambiguous.has(parent) || !published.has(parent)) row.parent_version_id = null;
  }
  return [...published.values(), ...remaining];
}

export function watchPublishedHistory(
  projectId: string,
  bridge: Pick<import('./api').WaviAPI, 'project' | 'on' | 'off'>,
  update: (value: { projectId: string; rows: unknown[] } | null) => void,
) {
  let request = 0;
  const refresh = async () => {
    const current = ++request;
    update(null);
    const result = await bridge.project.getCloudFiles({ cloudProjectId: projectId, historyOnly: true }).catch(() => null);
    if (current !== request) return;
    if (!result?.error && Array.isArray(result?.versions)) update({ projectId, rows: result.versions });
  };
  bridge.on('auth:account', refresh);
  void refresh();
  return () => {
    request++;
    bridge.off('auth:account', refresh);
    update(null);
  };
}
