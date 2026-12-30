import { useEffect, useRef, useState } from 'react';
import { Star } from 'lucide-react';
import type { AuditionResults, ScoutQuery } from '../../electron/sampleScout/audition';
import { api } from '../lib/api';
import { preparePreview } from '../lib/samplePreview';
import { useLibraryFavorites } from '../lib/useLibraryFavorites';

const control = 'control-focus rounded-md border border-border px-2 py-1 hover:bg-muted disabled:opacity-50';

export function SampleAudition({ query }: { query: ScoutQuery }) {
  const [related, setRelated] = useState<ScoutQuery>();
  const [result, setResult] = useState<AuditionResults | null>();
  const [index, setIndex] = useState(0);
  const [error, setError] = useState('');
  const { favorites, toggleFavorite } = useLibraryFavorites(setError);
  const bridge = api.scout;
  useEffect(() => {
    if (!bridge) return;
    let current = true;
    setIndex(0);
    setResult(undefined);
    setError('');
    bridge.list(related ?? query).then(value => {
      if (current) setResult(value);
    }).catch(() => { if (current) setResult(null); });
    return () => { current = false; };
  }, [bridge, query, related]);
  if (!bridge) return null;
  const item = result?.items[index];
  function check(request: Promise<boolean>, message: string) {
    setError('');
    void request.catch(() => false).then(ok => { if (!ok) setError(message); });
  }
  return <section aria-label="Sample Scout" className="mt-2 space-y-2 rounded-lg border border-border p-3 text-xs">
    <div className="flex items-center justify-between">
      <strong>{related ? 'Similar samples' : 'Sample Scout'}</strong>
      {related && <button type="button" className={control} onClick={() => setRelated(undefined)}>Back to suggestions</button>}
    </div>
    {!item || !result ? <p role="status">{result === undefined ? 'Checking local library…' :
      result === null ? 'Sample index unavailable.' : 'No other matches in your library.'}</p> : <>
      <div className="max-h-32 space-y-1 overflow-auto">
        {result.items.map((sample, i) => <button type="button" key={sample.id} aria-pressed={i === index}
          className="control-focus block w-full rounded-md border border-transparent p-1.5 text-left hover:bg-muted aria-pressed:border-primary aria-pressed:bg-muted"
          onClick={() => { setIndex(i); setError(''); }}>
          <span className="block truncate">{sample.name}</span>
          <span className="text-muted-foreground">{sample.source} · Licence: {sample.licence}</span>
        </button>)}
      </div>
      <Transport key={item.id} item={item} result={result} />
      <div className="flex flex-wrap gap-2">
        <button type="button" aria-pressed={favorites.has(item.id)} className={control} onClick={() => toggleFavorite(item.id)}>
          <Star className="inline h-3 w-3" fill={favorites.has(item.id) ? 'currentColor' : 'none'} /> Favorite
        </button>
        <button type="button" className={control}
          onClick={() => setRelated({ ...query, role: item.role ?? undefined, similarId: item.id })}>More like this</button>
        <button type="button" className={control} onClick={() => check(bridge.splice(item.role ?? 'samples'), 'Could not open Splice.')}>
          Open in Splice · {item.role ?? 'samples'}
        </button>
        <span draggable className={control + ' cursor-grab'} onDragStart={event => {
          event.preventDefault();
          check(bridge.drag(item.id), 'Could not drag. Check your watched folder.');
        }}>Drag original into DAW</span>
      </div>
      {error && <p role="alert">{error}</p>}
    </>}
  </section>;
}

function Transport({ item, result }: { item: AuditionResults['items'][number]; result: AuditionResults }) {
  const [shift, setShift] = useState(0);
  const [match, setMatch] = useState(true);
  const [status, setStatus] = useState<'idle' | 'loading' | 'playing' | 'error'>('idle');
  const generation = useRef(0);
  const player = useRef<Awaited<ReturnType<typeof preparePreview>>>();
  function release() {
    generation.current++;
    player.current?.dispose();
    player.current = undefined;
  }
  useEffect(() => release, []);
  function stop() {
    release();
    setStatus('idle');
  }
  const ratio = result.tempo && item.bpm ? result.tempo / item.bpm : null;
  async function play() {
    const current = ++generation.current;
    setStatus('loading');
    try {
      const data = item.media && await api.readMediaBuffer?.(item.media);
      if (current !== generation.current) return;
      if (!data) throw new Error('Unavailable');
      const preview = await preparePreview(data, match && ratio ? ratio : 1, shift);
      if (current !== generation.current) return preview.dispose();
      player.current = preview;
      preview.audio.onended = stop;
      preview.audio.onerror = () => { release(); setStatus('error'); };
      await preview.audio.play();
      if (current === generation.current) setStatus('playing');
    } catch {
      if (current === generation.current) { release(); setStatus('error'); }
    }
  }
  const active = status === 'loading' || status === 'playing';
  return <>
    <p>Sample: {item.bpm ? item.bpm + ' BPM' + (item.namedTempo ? ' (name)' : '') : 'tempo unknown'} · {item.key ?? 'key unknown'}{item.namedKey && item.key ? ' (name)' : ''}
      {' → '}Session: {result.tempo ? result.tempo + ' BPM' : 'tempo unknown'} · {result.key ?? 'key unknown'}</p>
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className={control} onClick={active ? stop : play}>
        {status === 'loading' ? 'Cancel' : active ? 'Stop' : 'Audition'}
      </button>
      <label><input type="checkbox" checked={!!ratio && match} disabled={!ratio}
        onChange={e => { stop(); setMatch(e.target.checked); }} /> Session tempo</label>
      <label>Pitch <select className="bg-background" value={shift} onChange={e => { stop(); setShift(Number(e.target.value)); }}>
        {Array.from({ length: 25 }, (_, i) => <option key={i} value={i - 12}>{i > 12 ? '+' : ''}{i - 12} st</option>)}
      </select></label>
    </div>
    {status === 'error' && <p role="alert">Check the watched folder or try a smaller shift. Preview supports decodable mono/stereo samples up to 30 seconds and 16 MiB.</p>}
  </>;
}
