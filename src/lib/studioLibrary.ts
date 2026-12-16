import type { LibraryFile, Project } from '../types';
import type { WatchedFolder } from './api';

export type IndexedFile = Omit<LibraryFile, 'project_id'> & {
  project_id: string | null;
  local_status?: string | null;
  cloud_asset_id?: string | null;
};

export const LIBRARY_FILTERS = [
  ['all', 'All files'], ['ableton', 'Ableton'], ['fl', 'FL Studio'], ['audio', 'Audio'],
  ['stems', 'Stems'], ['recordings', 'Recordings'], ['references', 'References'],
  ['versions', 'Versions'], ['favorites', 'Favorites'],
] as const;
export type LibraryFilter = (typeof LIBRARY_FILTERS)[number][0];

const audioTypes = new Set(['wav', 'mp3', 'aif', 'aiff', 'flac', 'm4a', 'aac', 'ogg']);
const safeId = /^[A-Za-z0-9_-]+$/;

function localFileState(file: IndexedFile, folders: readonly WatchedFolder[]) {
  const present = file.local_status ? file.local_status === 'present' : file.sync_status !== 'missing';
  if (!present) return 'unavailable';
  const roots = folders.filter(folder => isInWatchedFolder(file.file_path, folder.path));
  if (roots.some(folder => folder.available)) return 'watched';
  return roots.length ? 'unavailable' : 'unwatched';
}

export function fileAvailability(file: IndexedFile, folders: readonly WatchedFolder[]) {
  return {
    local: localFileState(file, folders) !== 'unavailable',
    cloud: Boolean(file.cloud_asset_id || file.cloud_url || file.sync_status === 'synced'),
  };
}

export function localAudioUrl(file: IndexedFile, folders: readonly WatchedFolder[]) {
  const owner = file.project_id ?? 'standalone';
  if (!audioTypes.has(file.file_type.toLowerCase()) || !safeId.test(owner) || !safeId.test(file.id) ||
      localFileState(file, folders) !== 'watched') return null;
  return `wavi-media://asset/${owner}/${file.id}`;
}

export function isInWatchedFolder(filePath: string, root: string) {
  const normalized = root.replace(/\\/g, '/').replace(/\/+$/, '');
  return filePath.replace(/\\/g, '/').startsWith(`${normalized}/`);
}

export function matchesLibraryFilter(file: IndexedFile, filter: LibraryFilter, favorites: ReadonlySet<string>) {
  const type = file.file_type.toLowerCase();
  switch (filter) {
    case 'all': return true;
    case 'ableton': return type === 'als';
    case 'fl': return type === 'flp';
    case 'audio': return audioTypes.has(type);
    case 'stems': return file.role === 'stem';
    case 'recordings': return audioTypes.has(type) && /(?:^|[ /\\_.-])(?:recordings?|takes?)(?=[ /\\_.-]|\d|$)/i.test(file.file_path);
    case 'references': return file.role === 'reference';
    case 'versions': return ['mix', 'master'].includes(file.role) || /\b(?:v(?:ersion)?\s*\d+)\b/i.test(file.file_name);
    case 'favorites': return favorites.has(file.id);
  }
}

export function libraryFilterRows(files: IndexedFile[], projects: Project[], filter: LibraryFilter) {
  if (filter !== 'ableton' && filter !== 'fl' && filter !== 'favorites') return files;
  const indexedPaths = new Set(files.map(file => file.file_path));
  const sessions = projects.flatMap((project): IndexedFile[] => {
    const fileName = project.file_path.split(/[/\\]/).pop();
    if (!fileName || indexedPaths.has(project.file_path)) return [];
    const type = fileName.match(/\.(als|flp)$/i)?.[1].toLowerCase();
    if (!type || (filter === 'ableton' && type !== 'als') || (filter === 'fl' && type !== 'flp')) return [];
    return [{
      id: project.id, project_id: project.id, file_path: project.file_path, file_name: fileName,
      file_type: type, file_size: project.file_size, sync_status: project.sync_status, cloud_url: null,
      cloud_asset_id: project.cloud_id, checksum: null, bpm: null, key_note: null, duration: null,
      role: 'project', created_at: project.created_at, modified_at: project.modified_at,
      project_name: project.project_name, daw_type: project.daw_type,
    }];
  });
  return [...files, ...sessions].sort((a, b) => b.modified_at.localeCompare(a.modified_at));
}

export function measurePeaks(channels: readonly Float32Array[], bins = 64) {
  const frames = channels[0]?.length ?? 0;
  const peaks: number[] = [];
  if (!frames) return peaks;
  for (let i = 0; i < Math.min(frames, bins); i++) {
    const start = Math.floor(i * frames / Math.min(frames, bins));
    const end = Math.floor((i + 1) * frames / Math.min(frames, bins));
    let peak = 0;
    for (const samples of channels) {
      for (let frame = start; frame < end; frame++) peak = Math.max(peak, Math.abs(samples[frame]));
    }
    peaks.push(Math.min(1, peak));
  }
  return peaks;
}
