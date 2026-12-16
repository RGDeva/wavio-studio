import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, AudioLines, Cloud, File as FileIcon, Folder, HardDrive, Music2, Pause, Play, Plus, RefreshCw, Search, Star } from 'lucide-react';
import { api, type WatchedFolder } from '../lib/api';
import { cn, formatBytes, formatRelativeTime, truncatePath } from '../lib/utils';
import { fileAvailability, isInWatchedFolder, LIBRARY_FILTERS, libraryFilterRows, localAudioUrl, matchesLibraryFilter, type IndexedFile, type LibraryFilter } from '../lib/studioLibrary';
import { Button } from '../components/ui/Button';
import { IconButton } from '../components/ui/IconButton';
import { Input } from '../components/ui/Input';
import { EmptyState } from '../components/ui/EmptyState';
import { ErrorState } from '../components/ui/ErrorState';
import { PageHeader } from '../components/ui/PageHeader';
import { WaveformPreview } from '../components/ui/Waveform';
import { LibraryTransport } from '../components/LibraryTransport';
import { SyncStatusBadge } from '../components/SyncStatusBadge';
import type { Page, Project } from '../types';

const PAGE_SIZE = 40;
const INDEX_BATCH = 500;
const FAVORITES_KEY = 'studio-library-favorites';
const selectClass = 'control-focus h-9 rounded-md border border-border bg-background px-2.5 text-xs text-fg-secondary';

async function getIndex() {
  const files: IndexedFile[] = [];
  for (let offset = 0; ; offset += INDEX_BATCH) {
    const page: IndexedFile[] = await api.files.getAll(INDEX_BATCH, offset);
    files.push(...page);
    if (page.length < INDEX_BATCH) return files;
  }
}

function initialFavorites(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? '[]');
    return new Set(Array.isArray(saved) ? saved.filter(id => typeof id === 'string') : []);
  } catch { return new Set(); }
}

function formatTime(seconds: number | null) {
  if (seconds == null || !Number.isFinite(seconds)) return '—';
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}

export function LibraryPage({ visible, onNavigate, onOpenProject }: {
  visible?: boolean;
  onNavigate: (page: Page) => void;
  onOpenProject: (projectId: string) => void;
}) {
  const [files, setFiles] = useState<IndexedFile[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [folders, setFolders] = useState<WatchedFolder[]>([]);
  const [favorites, setFavorites] = useState(initialFavorites);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<LibraryFilter>('all');
  const [folder, setFolder] = useState('');
  const [sort, setSort] = useState('recent');
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [selected, setSelected] = useState<IndexedFile | null>(null);
  const [playing, setPlaying] = useState(false);
  const [playProgress, setPlayProgress] = useState(0);
  const audioRef = useRef<HTMLAudioElement>(null);
  const request = useRef(0);
  const watchedRoots = useMemo(() => folders.filter(folder => folder.available).map(folder => folder.path), [folders]);

  const refresh = useCallback(async () => {
    const sequence = ++request.current;
    try {
      const [indexed, projectRows, watched] = await Promise.all([getIndex(), api.projects.getAll(), api.folders.getAll()]);
      if (sequence !== request.current) return;
      setFiles(indexed);
      setProjects(projectRows as Project[]);
      setFolders(watched);
      setFolder(current => watched.some(folder => folder.path === current) ? current : '');
      setFailure(false);
    } catch {
      if (sequence === request.current) setFailure(true);
    } finally {
      if (sequence === request.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!visible) return;
    void refresh();
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 800);
    };
    api.on('watcher:event', schedule);
    api.on('sync:progress', schedule);
    return () => {
      request.current++;
      clearTimeout(timer);
      api.off('watcher:event', schedule);
      api.off('sync:progress', schedule);
    };
  }, [refresh, visible]);

  useEffect(() => { if (!visible) audioRef.current?.pause(); }, [visible]);

  const runAction = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setActionError('');
    try { await action(); await refresh(); }
    catch { setActionError('The operation could not be completed. Try again.'); }
    finally { setBusy(false); }
  };

  const toggleFavorite = (id: string) => {
    const next = new Set(favorites);
    if (next.has(id)) next.delete(id); else next.add(id);
    setFavorites(next);
    try { localStorage.setItem(FAVORITES_KEY, JSON.stringify([...next])); }
    catch { setActionError('Favorites are available for this session only.'); }
  };

  const play = async (file: IndexedFile) => {
    const audio = audioRef.current;
    if (!audio) return;
    setActionError('');
    if (selected?.id === file.id && !audio.paused) { audio.pause(); return; }
    const source = localAudioUrl(file, watchedRoots);
    if (!source) return;
    if (selected?.id !== file.id || audio.getAttribute('src') !== source) {
      audio.src = source;
      setSelected(file);
      setPlayProgress(0);
    }
    try { await audio.play(); }
    catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setActionError('This audio file could not be played.');
    }
  };

  const displayed = useMemo(() => {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matching = libraryFilterRows(files, projects, filter).filter(file => {
      if (folder && !isInWatchedFolder(file.file_path, folder)) return false;
      if (!matchesLibraryFilter(file, filter, favorites)) return false;
      const metadata = [file.file_name, file.project_name, file.role, file.daw_type, file.bpm, file.key_note, file.file_type].join(' ').toLowerCase();
      return terms.every(term => metadata.includes(term));
    });
    if (sort === 'name') return matching.sort((a, b) => a.file_name.localeCompare(b.file_name));
    if (sort === 'duration') return matching.sort((a, b) => (b.duration ?? -1) - (a.duration ?? -1));
    if (sort === 'size') return matching.sort((a, b) => b.file_size - a.file_size);
    return matching;
  }, [favorites, files, projects, filter, folder, query, sort]);

  const recents = useMemo(() => [...projects].sort((a, b) => b.modified_at.localeCompare(a.modified_at)).slice(0, 3), [projects]);
  const dependencyWarnings = useMemo(() => {
    const warnings = new Set<string>();
    for (const file of files) if (file.project_id && !fileAvailability(file).local) warnings.add(file.project_id);
    return warnings;
  }, [files]);
  const maxPage = Math.max(0, Math.ceil(displayed.length / PAGE_SIZE) - 1);
  const currentPage = Math.min(page, maxPage);
  const rows = displayed.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);

  return (
    <div className="h-full overflow-y-auto"
      onDragOver={event => event.preventDefault()}
      onDrop={event => {
        event.preventDefault();
        const paths = [...event.dataTransfer.files].map(file => (file as File & { path?: string }).path).filter((path): path is string => !!path);
        if (paths.length && !busy) void runAction(() => api.files.import(paths));
      }}>
      <audio ref={audioRef} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
        onTimeUpdate={event => {
          const audio = event.currentTarget;
          setPlayProgress(Number.isFinite(audio.duration) && audio.duration ? audio.currentTime / audio.duration : 0);
        }} />
      {selected && <LibraryTransport fileName={selected.file_name} playing={playing}
        canPlay={Boolean(localAudioUrl(selected, watchedRoots))} onToggle={() => void play(selected)} />}
      <PageHeader title="Library" subtitle={loading ? 'Reading the local index…' : `${files.length} indexed files · ${folders.length} watched ${folders.length === 1 ? 'folder' : 'folders'}`}
        className="px-6 pb-4 pt-6"
        actions={<>
          <Button variant="outline" onClick={() => onNavigate('folders')}><Folder /> Watch folders</Button>
          <Button variant="outline" onClick={() => void runAction(api.sync.now)} disabled={busy}><Cloud /> Sync</Button>
          <Button variant="primary" onClick={() => void runAction(api.files.addViaDialog)} disabled={busy}><Plus /> Add files</Button>
          <IconButton label="Refresh library" onClick={() => void refresh()} disabled={busy}><RefreshCw /></IconButton>
        </>} />

      <div className="space-y-5 px-6 pb-5">
        {actionError && <p role="alert" className="text-xs text-warning">{actionError}</p>}
        {recents.length > 0 && filter === 'all' && !query && !folder && (
          <section aria-labelledby="library-recent">
            <h2 id="library-recent" className="mb-2 text-sm font-semibold text-fg">Recently modified projects</h2>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {recents.map(project => (
                <button type="button" key={project.id} onClick={() => onOpenProject(project.id)}
                  className="control-focus flex min-w-0 items-center gap-3 rounded-md border border-border-subtle bg-surface-2 px-3 py-2.5 text-left hover:border-border hover:bg-surface-3">
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-background text-primary"><Music2 size={15} aria-hidden /></span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-fg">{project.project_name}</span>
                    <span className="block truncate text-meta text-fg-tertiary">{project.daw_type} · {formatRelativeTime(project.modified_at)}</span>
                  </span>
                  {dependencyWarnings.has(project.id) && <AlertTriangle size={14} className="shrink-0 text-warning" aria-label="Missing dependencies" />}
                </button>
              ))}
            </div>
          </section>
        )}

        <section aria-label="Indexed files" className="overflow-hidden rounded-lg border border-border-subtle bg-surface-2">
          <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle px-3 py-3">
            <label className="relative min-w-44 flex-1">
              <Search size={15} aria-hidden className="pointer-events-none absolute left-3 top-2.5 text-fg-quaternary" />
              <Input type="search" aria-label="Search library" placeholder="Search files, projects, key or BPM" value={query} className="w-full pl-9"
                onChange={event => { setQuery(event.target.value); setPage(0); }} />
            </label>
            <select aria-label="Watched folder" className={cn(selectClass, 'max-w-48')} value={folder}
              onChange={event => { setFolder(event.target.value); setPage(0); }}>
              <option value="">All folders</option>
              {folders.map(({ path, available }) => (
                <option key={path} value={path} title={path}>{truncatePath(path, 35)}{available ? '' : ' (unavailable)'}</option>
              ))}
            </select>
            <select aria-label="Sort library" className={selectClass} value={sort}
              onChange={event => { setSort(event.target.value); setPage(0); }}>
              <option value="recent">Recently modified</option>
              <option value="name">Name</option>
              <option value="duration">Duration</option>
              <option value="size">Size</option>
            </select>
          </div>
          <div role="group" aria-label="File filters" className="flex flex-wrap gap-1 border-b border-border-subtle px-3 py-2">
            {LIBRARY_FILTERS.map(([id, label]) => (
              <Button key={id} type="button" size="compact" variant="ghost" aria-pressed={filter === id}
                className={filter === id ? 'bg-primary/10 text-primary hover:text-primary' : undefined}
                onClick={() => { setFilter(id); setPage(0); }}>{label}</Button>
            ))}
          </div>
          {failure ? <ErrorState title="Couldn’t read the library" description="The local index did not respond." onRetry={refresh} /> : loading ? (
            <p role="status" className="px-4 py-8 text-sm text-fg-tertiary">Loading indexed files…</p>
          ) : !rows.length ? (
            <EmptyState icon={AudioLines} title={files.length || projects.length ? 'No matching files' : 'Your library is empty'}
              description={files.length || projects.length ? 'Try another filter, folder or search term.' : 'Add files or watch a folder to start indexing your work.'} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[660px] table-fixed text-left">
                <thead className="bg-background/60 text-meta uppercase tracking-wider text-fg-quaternary">
                  <tr className="h-9">
                    <th className="w-11"><span className="sr-only">Play</span></th>
                    <th className="w-[34%] font-medium">Name</th>
                    <th className="w-[21%] pr-3 font-medium">Waveform</th>
                    <th className="w-[17%] font-medium">Audio</th>
                    <th className="w-[18%] font-medium">Availability</th>
                    <th className="w-10"><span className="sr-only">Favorite</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {rows.map(file => {
                    const media = localAudioUrl(file, watchedRoots);
                    const availability = fileAvailability(file);
                    const isSelected = file.id === selected?.id;
                    const starred = favorites.has(file.id);
                    return (
                      <tr key={file.id} className={cn('h-12 hover:bg-layer-1', isSelected && 'bg-primary/5')}>
                        <td className="pl-1.5">
                          {media ? <IconButton label={isSelected && playing ? `Pause ${file.file_name}` : `Play ${file.file_name}`} onClick={() => void play(file)} className={isSelected ? 'text-primary' : ''}>
                            {isSelected && playing ? <Pause /> : <Play />}
                          </IconButton> : <span className="flex size-8 items-center justify-center text-fg-quaternary"><FileIcon size={14} aria-hidden /></span>}
                        </td>
                        <td className="min-w-0 pr-3">
                          <button type="button" className="control-focus block max-w-full truncate text-sm font-medium text-fg hover:text-primary" title={file.file_path}
                            onClick={() => file.project_id ? onOpenProject(file.project_id) : void api.shell.revealInFinder(file.file_path)}>{file.file_name}</button>
                          <span className="block truncate text-meta text-fg-tertiary">{file.project_name || 'Standalone'} · {file.role === 'unknown' ? formatBytes(file.file_size) : file.role}</span>
                        </td>
                        <td className="pr-4">
                          {media && file.file_size <= 16 * 1024 * 1024 ? (
                            <WaveformPreview key={`${media}:${file.modified_at}`} source={media} enabled={visible === true} progress={isSelected ? playProgress : 0} />
                          ) : <span className="text-meta text-fg-quaternary">—</span>}
                        </td>
                        <td className="pr-2 font-mono text-meta text-fg-tertiary">
                          <span className="block truncate">{formatTime(file.duration)}{file.bpm ? ` · ${file.bpm} BPM` : ''}</span>
                          {file.key_note && <span className="block truncate">{file.key_note}</span>}
                        </td>
                        <td>
                          <div className="flex items-center gap-1.5">
                            <span aria-label={availability.local ? 'Local file available' : 'Local file missing'} title={availability.local ? 'Local file available' : 'Local file missing'} className={availability.local ? 'text-fg-tertiary' : 'text-warning'}><HardDrive size={13} aria-hidden /></span>
                            <span aria-label={availability.cloud ? 'Cloud copy available' : 'No cloud copy'} title={availability.cloud ? 'Cloud copy available' : 'No cloud copy'} className={availability.cloud ? 'text-primary' : 'text-fg-quaternary'}><Cloud size={14} aria-hidden /></span>
                            <SyncStatusBadge status={availability.local ? file.sync_status : 'missing'} />
                          </div>
                        </td>
                        <td className="pr-1">
                          <IconButton label={starred ? `Remove ${file.file_name} from favorites` : `Favorite ${file.file_name}`}
                            aria-pressed={starred} className={starred ? 'text-warning' : ''} onClick={() => toggleFavorite(file.id)}>
                            <Star className={starred ? 'fill-current' : ''} />
                          </IconButton>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <footer className="flex items-center justify-between border-t border-border-subtle px-3 py-2 text-xs text-fg-tertiary">
            <span>{displayed.length} {displayed.length === 1 ? 'result' : 'results'}</span>
            {maxPage > 0 && <div className="flex items-center gap-2">
              <Button size="compact" variant="outline" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Previous</Button>
              <span>{currentPage + 1} / {maxPage + 1}</span>
              <Button size="compact" variant="outline" disabled={currentPage === maxPage} onClick={() => setPage(currentPage + 1)}>Next</Button>
            </div>}
          </footer>
        </section>
      </div>
    </div>
  );
}
