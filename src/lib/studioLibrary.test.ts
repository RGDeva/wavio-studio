import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LibraryTransport } from '../components/LibraryTransport';
import { fileAvailability, isInWatchedFolder, libraryFilterRows, localAudioUrl, matchesLibraryFilter, measurePeaks, type IndexedFile } from './studioLibrary';
import type { Project } from '../types';

const audio: IndexedFile = {
  id: 'audio-1', project_id: null, file_path: '/Studio/Recordings/Take 02.wav', file_name: 'Take 02.wav',
  file_type: 'wav', file_size: 24, sync_status: 'pending', cloud_url: null, checksum: null,
  bpm: null, key_note: null, duration: null, role: 'unknown', created_at: '', modified_at: '',
  project_name: null, daw_type: null,
};
const watchedRoots = [{ path: '/Studio', available: true }];

describe('indexed Library presentation', () => {
  it('offers pause and resume for a selected track even when no Library row matches', () => {
    const shown = libraryFilterRows([audio], [], 'ableton').filter(file => matchesLibraryFilter(file, 'ableton', new Set()));
    expect(shown).toEqual([]);
    const render = (playing: boolean) => renderToStaticMarkup(createElement(LibraryTransport, {
      fileName: audio.file_name, playing, canPlay: true, onToggle: () => {},
    }));
    expect(render(true)).toContain('aria-label="Pause playback"');
    expect(render(false)).toContain('aria-label="Resume playback"');
    expect(render(false)).toContain(audio.file_name);
  });

  it('finds native DAW sessions indexed only as projects, even with no indexed files', () => {
    const project: Project = {
      id: 'live', project_name: 'Live', file_path: '/Studio/Live.als', file_size: 100, daw_type: 'Ableton Live',
      version_count: 0, sync_status: 'pending', cloud_id: null, last_synced_at: null, created_at: '', modified_at: '',
    };
    const fl = { ...project, id: 'fl', project_name: 'Piano', file_path: 'C:\\Studio\\Piano.FLP', daw_type: 'FL Studio' };
    expect(libraryFilterRows([], [project, fl], 'ableton')).toMatchObject([{ file_name: 'Live.als', project_id: 'live' }]);
    expect(libraryFilterRows([], [project, fl], 'fl')).toMatchObject([{ file_name: 'Piano.FLP', project_id: 'fl' }]);
  });

  it('shows starred native sessions alongside starred audio in Favorites', () => {
    const session = (id: string, extension: string): Project => ({
      id, project_name: id, file_path: `/Studio/${id}.${extension}`, file_size: 100, daw_type: '',
      version_count: 0, sync_status: 'pending', cloud_id: null, last_synced_at: null, created_at: '', modified_at: '',
    });
    const favorites = new Set([audio.id, 'live', 'fl']);
    const rows = libraryFilterRows([audio], [session('live', 'als'), session('fl', 'flp'), session('other', 'als')], 'favorites');
    expect(rows.filter(file => matchesLibraryFilter(file, 'favorites', favorites)).map(file => file.id))
      .toEqual([audio.id, 'live', 'fl']);
  });

  it('uses indexed roles, paths, and saved ids for filters', () => {
    expect(matchesLibraryFilter(audio, 'recordings', new Set())).toBe(true);
    expect(matchesLibraryFilter(audio, 'references', new Set())).toBe(false);
    expect(matchesLibraryFilter({ ...audio, role: 'reference' }, 'references', new Set())).toBe(true);
    expect(matchesLibraryFilter(audio, 'favorites', new Set([audio.id]))).toBe(true);
    expect(matchesLibraryFilter({ ...audio, file_type: 'als' }, 'ableton', new Set())).toBe(true);
    expect(isInWatchedFolder(audio.file_path, '/Studio/')).toBe(true);
    expect(isInWatchedFolder('/Studio Archive/a.wav', '/Studio')).toBe(false);
    expect(isInWatchedFolder('C:\\Studio\\a.wav', 'C:\\Studio')).toBe(true);
  });

  it('keeps local status independent of cloud status and only uses opaque URLs', () => {
    expect(localAudioUrl(audio, watchedRoots)).toBe('wavi-media://asset/standalone/audio-1');
    const missing = { ...audio, local_status: 'missing', cloud_asset_id: 'cloud-1' };
    expect(fileAvailability(missing, watchedRoots)).toEqual({ local: false, cloud: true });
    expect(localAudioUrl(missing, watchedRoots)).toBeNull();
    expect(localAudioUrl({ ...audio, id: '../escape' }, watchedRoots)).toBeNull();
  });

  it('does not offer playback for an audio import outside approved watched folders', () => {
    const imported = { ...audio, file_path: '/Studio Archive/Take 02.wav' };
    expect(fileAvailability(imported, watchedRoots).local).toBe(true);
    expect(localAudioUrl(imported, watchedRoots)).toBeNull();
    expect(localAudioUrl(audio, [])).toBeNull();
  });

  it('reports unavailable watched files even when the index still marks them present', () => {
    const file = { ...audio, local_status: 'present', cloud_asset_id: 'cloud-1' };
    const offline = [{ path: '/Studio', available: false }, { path: '/Studio Archive', available: true }];
    expect(fileAvailability(file, offline)).toEqual({ local: false, cloud: true });
    expect(localAudioUrl(file, offline)).toBeNull();
    expect(fileAvailability(file, watchedRoots)).toEqual({ local: true, cloud: true });
    expect(localAudioUrl(file, watchedRoots)).toBe('wavi-media://asset/standalone/audio-1');
  });

  it('computes absolute peak bins from both decoded channels, including the final sample', () => {
    expect(measurePeaks([Float32Array.of(0, -0.5, 0, 0, 0.25), Float32Array.of(0, 0, 0, 0, -1)], 2))
      .toEqual([0.5, 1]);
    expect(measurePeaks([])).toEqual([]);
  });
});
