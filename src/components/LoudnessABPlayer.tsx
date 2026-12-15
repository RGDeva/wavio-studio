import { useEffect, useRef, useState } from 'react';
import { Loader2, Pause, Play } from 'lucide-react';
import { computeGainMatch, measureIntegratedLufs, type LoudnessMetrics } from '../lib/loudnessAB';
import { cn } from '../lib/utils';

export interface ABVersion {
  id: string;
  label: string;
  sublabel?: string;
  url: string;
}

type Side = 'A' | 'B';
type Pair<T> = [T, T];
type Decoded = { context: AudioContext; buffers: Pair<AudioBuffer>; meters: Pair<LoudnessMetrics> };
type Ramp = { from: number; to: number; start: number; end: number };
type Deck = { source: AudioBufferSourceNode; volume: GainNode; ramp: Ramp };
type Playback = { start: number; offset: number; decks: Pair<Deck> };
type LoadState = { kind: 'loading' } | { kind: 'fallback' } | { kind: 'decoded'; audio: Decoded };

const FADE_SECONDS = 0.025;
const formatTime = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
const formatLufs = (meter?: LoudnessMetrics) => !meter ? '—' : meter.isSilent ? 'Below gate' : `${meter.lufs.toFixed(1)} LUFS`;

async function decode(context: AudioContext, url: string, signal: AbortSignal): Promise<AudioBuffer> {
  const bridge = typeof window !== 'undefined' ? window.waviAPI : undefined;
  if (url.startsWith('wavi-media://') && bridge?.readMediaBuffer) {
    const bytes = await bridge.readMediaBuffer(url);
    signal.throwIfAborted();
    if (!bytes) throw new Error('Audio could not be read');
    return context.decodeAudioData(bytes);
  }
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error('Audio could not be read');
  return context.decodeAudioData(await response.arrayBuffer());
}

function measure(buffer: AudioBuffer) {
  return measureIntegratedLufs(
    Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i)),
    buffer.sampleRate,
  );
}

function stop(playback: Playback | null) {
  playback?.decks.forEach(({ source, volume }) => {
    source.stop();
    source.disconnect();
    volume.disconnect();
  });
}

function fade(deck: Deck, to: number, now: number) {
  const { ramp, volume } = deck;
  const fraction = Math.max(0, Math.min(1, (now - ramp.start) / (ramp.end - ramp.start)));
  const from = ramp.from + (ramp.to - ramp.from) * fraction;
  volume.gain.cancelScheduledValues(now);
  volume.gain.setValueAtTime(from, now);
  volume.gain.linearRampToValueAtTime(to, now + FADE_SECONDS);
  deck.ramp = { from, to, start: now, end: now + FADE_SECONDS };
}

export function LoudnessABPlayer({ versions, defaultAId, defaultBId }: {
  versions: ABVersion[];
  defaultAId?: string;
  defaultBId?: string;
}) {
  const [aId, setAId] = useState(defaultAId);
  const [bId, setBId] = useState(defaultBId);
  const [active, setActive] = useState<Side>('A');
  const [match, setMatch] = useState(true);
  const a = versions.find(version => version.id === aId)
    ?? versions.find(version => version.id !== bId)
    ?? versions[0];
  const b = versions.find(version => version.id === bId && version.id !== a?.id)
    ?? versions.find(version => version.id !== a?.id);
  if (!a || !b) return <p className="rounded-lg border border-border bg-surface-2 p-4 text-sm text-muted-fg">Two playable versions are needed to compare.</p>;

  const picks = ([['A', a, b], ['B', b, a]] as const).map(([side, version, other]) => (
    <label key={side} className="grid min-w-0 gap-1.5 text-xs text-muted-fg">
      {side === 'A' ? 'Version A' : 'Version B'}
      <select value={version.id} onChange={event => {
        setAId(side === 'A' ? event.target.value : a.id);
        setBId(side === 'B' ? event.target.value : b.id);
      }}
        className="control-focus min-h-9 w-full min-w-0 rounded-md border border-border bg-background px-2.5 text-sm text-foreground">
        {versions.map(item => <option key={item.id} value={item.id} disabled={item.id === other.id}>{item.label}</option>)}
      </select>
      {version.sublabel && <span className="truncate">{version.sublabel}</span>}
    </label>
  ));

  return (
    <div className="grid gap-4 rounded-lg border border-border bg-surface-2 p-4 text-foreground">
      <div className="grid grid-cols-2 gap-3">{picks}</div>
      <ComparisonTransport
        key={JSON.stringify([a.id, b.id, a.url, b.url])}
        urls={[a.url, b.url]} active={active} onActive={setActive}
        match={match} onMatch={setMatch}
      />
    </div>
  );
}

function ComparisonTransport({ urls: [urlA, urlB], active, onActive, match, onMatch }: {
  urls: Pair<string>;
  active: Side;
  onActive: (side: Side) => void;
  match: boolean;
  onMatch: (match: boolean) => void;
}) {
  const [load, setLoad] = useState<LoadState>({ kind: 'loading' });
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [nativeDuration, setNativeDuration] = useState(0);
  const [error, setError] = useState(false);
  const audio = useRef<HTMLAudioElement>(null);
  const playback = useRef<Playback | null>(null);
  const cursor = useRef(0);
  const pendingSeek = useRef<number | null>(null);
  const operation = useRef({ id: 0 }).current;
  const decoded = load.kind === 'decoded' ? load.audio : null;
  const duration = decoded ? Math.min(...decoded.buffers.map(buffer => buffer.duration)) : nativeDuration;
  const levels = decoded && computeGainMatch(...decoded.meters, match);
  const index = active === 'A' ? 0 : 1;
  const gainA = index === 0 ? levels ? levels.gainA : 1 : 0;
  const gainB = index === 1 ? levels ? levels.gainB : 1 : 0;
  const gainTargets = useRef<Pair<number>>([gainA, gainB]);
  const nativeUrl = useRef(active === 'A' ? urlA : urlB);

  useEffect(() => {
    const abort = new AbortController();
    let context: AudioContext | undefined;
    async function loadBoth() {
      try {
        const ctx = new AudioContext();
        context = ctx;
        const buffers = await Promise.all([decode(ctx, urlA, abort.signal), decode(ctx, urlB, abort.signal)]);
        if (abort.signal.aborted) return;
        setLoad({ kind: 'decoded', audio: { context: ctx, buffers, meters: [measure(buffers[0]), measure(buffers[1])] } });
      } catch {
        if (abort.signal.aborted) return;
        abort.abort();
        if (context) void context.close().catch(() => {});
        setLoad({ kind: 'fallback' });
      }
    }
    void loadBoth();
    return () => {
      abort.abort();
      operation.id++;
      stop(playback.current);
      playback.current = null;
      if (context && context.state !== 'closed') void context.close().catch(() => {});
    };
  }, [operation, urlA, urlB]);

  useEffect(() => {
    gainTargets.current = [gainA, gainB];
    if (!decoded || !playback.current) return;
    const now = decoded.context.currentTime;
    fade(playback.current.decks[0], gainA, now);
    fade(playback.current.decks[1], gainB, now);
  }, [decoded, gainA, gainB]);

  useEffect(() => {
    if (load.kind !== 'fallback' || !audio.current) return;
    const element = audio.current;
    element.src = nativeUrl.current;
    return () => {
      element.pause();
      element.removeAttribute('src');
      element.load();
    };
  }, [load.kind]);

  function updateTime(seconds: number) {
    cursor.current = seconds;
    setTime(seconds);
  }

  useEffect(() => {
    if (!decoded || !playing) return;
    let request: number;
    function tick() {
      const session = playback.current;
      if (!session || !decoded) return;
      const position = session.offset + Math.max(0, decoded.context.currentTime - session.start);
      if (position >= duration) {
        stop(session);
        playback.current = null;
        updateTime(duration);
        setPlaying(false);
      } else {
        updateTime(position);
        request = requestAnimationFrame(tick);
      }
    }
    request = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(request);
  }, [decoded, duration, playing]);

  function startAt(offset: number) {
    if (!decoded) return;
    const { context, buffers } = decoded;
    const start = context.currentTime + 0.012;
    const makeDeck = (buffer: AudioBuffer, target: number): Deck => {
      const source = context.createBufferSource();
      const volume = context.createGain();
      source.buffer = buffer;
      source.connect(volume);
      volume.connect(context.destination);
      volume.gain.setValueAtTime(target, context.currentTime);
      source.start(start, offset, duration - offset);
      return { source, volume, ramp: { from: target, to: target, start, end: start + FADE_SECONDS } };
    };
    stop(playback.current);
    playback.current = {
      start, offset, decks: [makeDeck(buffers[0], gainTargets.current[0]), makeDeck(buffers[1], gainTargets.current[1])],
    };
  }

  function playNative(element: HTMLAudioElement, request: number) {
    void element.play().then(() => {
      if (operation.id === request) setPlaying(true);
    }).catch(() => {
      if (operation.id === request) { setPlaying(false); setError(true); }
    });
  }

  async function togglePlayback() {
    const request = ++operation.id;
    setError(false);
    if (playing) {
      const session = playback.current;
      if (session && decoded) {
        updateTime(Math.min(duration, session.offset + Math.max(0, decoded.context.currentTime - session.start)));
        stop(session);
        playback.current = null;
      }
      audio.current?.pause();
      setPlaying(false);
      return;
    }
    if (decoded && duration > 0) {
      try {
        await decoded.context.resume();
        if (request !== operation.id) return;
        const offset = cursor.current >= duration ? 0 : cursor.current;
        startAt(offset);
        updateTime(offset);
        setPlaying(true);
      } catch {
        if (request === operation.id) setError(true);
      }
    } else if (audio.current) {
      playNative(audio.current, request);
    }
  }

  function switchTo(side: Side) {
    if (side === active) return;
    onActive(side);
    nativeUrl.current = side === 'A' ? urlA : urlB;
    const element = audio.current;
    if (!element) return;
    const request = ++operation.id;
    pendingSeek.current ??= element.readyState ? element.currentTime : cursor.current;
    element.pause();
    element.src = nativeUrl.current;
    setNativeDuration(0);
    setError(false);
    if (playing) playNative(element, request);
  }

  function seek(next: number) {
    if (decoded && playing) {
      if (next < duration) startAt(next);
      else {
        stop(playback.current);
        playback.current = null;
        setPlaying(false);
      }
    }
    if (audio.current) audio.current.currentTime = next;
    updateTime(next);
  }

  const button = 'control-focus inline-flex min-h-9 items-center justify-center rounded-md border border-border bg-background px-3 text-sm font-medium text-foreground transition-colors enabled:hover:bg-surface-3 disabled:opacity-60';

  return (
    <section aria-label="Version A/B player" tabIndex={0}
      className="control-focus grid gap-3 rounded-md"
      onKeyDown={event => {
        const target = event.target as HTMLElement;
        if (event.altKey || event.ctrlKey || event.metaKey || event.repeat || target.matches('input, select')) return;
        const key = event.key.toLowerCase();
        if (key === 'a' || key === 'b') { event.preventDefault(); switchTo(key === 'a' ? 'A' : 'B'); }
        else if (key === ' ' && !target.matches('button')) { event.preventDefault(); void togglePlayback(); }
      }}>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={cn(button, 'w-9 px-0')} onClick={() => void togglePlayback()} disabled={load.kind === 'loading'}
          aria-label={playing ? 'Pause comparison' : 'Play comparison'}>
          {playing ? <Pause size={16} aria-hidden /> : <Play size={16} aria-hidden />}
        </button>
        {(['A', 'B'] as const).map(side => (
          <button type="button" key={side} aria-pressed={active === side} onClick={() => switchTo(side)}
            className={cn(button, 'min-w-9', active === side && 'border-primary bg-primary text-primary-foreground enabled:hover:bg-primary')}>
            {side}
          </button>
        ))}
        <button type="button" role="switch" aria-label="Loudness Match" aria-checked={match && Boolean(levels && levels.targetLufs !== null)}
          disabled={!levels || levels.targetLufs === null} onClick={() => onMatch(!match)} className={cn(button, 'ml-auto')}>
          Loudness Match {match && levels && levels.targetLufs !== null ? 'On' : 'Off'}
        </button>
      </div>
      <div className="audio-readout flex items-center gap-3 text-xs">
        <span>{formatTime(Math.min(time, duration))}</span>
        <input className="control-focus h-6 min-w-0 flex-1 rounded accent-primary disabled:opacity-50" type="range" aria-label="Comparison timeline"
          min={0} max={duration || 1} step={0.01} value={Math.min(time, duration)} disabled={!duration}
          onChange={event => seek(Number(event.target.value))} />
        <span>{formatTime(duration)}</span>
      </div>
      <div className="audio-readout grid grid-cols-2 gap-x-3 gap-y-2 rounded-md border border-border-subtle bg-background px-3 py-2.5 text-xs text-muted-fg">
        <span>A: {formatLufs(decoded?.meters[0])}</span>
        <span>B: {formatLufs(decoded?.meters[1])}</span>
        <span>Δ {levels && levels.targetLufs !== null ? `${levels.deltaDb.toFixed(1)} dB` : '—'}</span>
        <span>Trim {active}: {(levels ? index === 0 ? levels.trimDbA : levels.trimDbB : 0).toFixed(1)} dB</span>
      </div>
      {load.kind === 'loading' && (
        <p role="status" className="flex items-center gap-2 text-xs text-muted-fg">
          <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden /> Measuring both versions…
        </p>
      )}
      {(load.kind === 'fallback' || (levels && levels.targetLufs === null)) && (
        <p role="status" className="w-fit rounded-md border border-border bg-background px-2 py-1 text-xs text-muted-fg">Loudness match unavailable</p>
      )}
      {error && <p role="alert" className="rounded-md border border-destructive/30 px-3 py-2 text-xs text-destructive">This version could not be played.</p>}
      {load.kind === 'fallback' && <audio hidden ref={audio} preload="metadata"
        onLoadedMetadata={event => {
          const element = event.currentTarget;
          const length = Number.isFinite(element.duration) ? element.duration : 0;
          if (length && pendingSeek.current !== null) element.currentTime = Math.min(length, pendingSeek.current);
          pendingSeek.current = null;
          setNativeDuration(length);
          updateTime(element.currentTime);
        }}
        onTimeUpdate={event => {
          if (pendingSeek.current === null) updateTime(event.currentTarget.currentTime);
        }}
        onEnded={() => setPlaying(false)}
        onError={() => { setError(true); setPlaying(false); }}
      />}
    </section>
  );
}
