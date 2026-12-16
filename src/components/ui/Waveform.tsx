import { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { measurePeaks } from '../../lib/studioLibrary';

let decodeQueue = Promise.resolve();

export function Waveform({ peaks, progress = 0 }: { peaks: readonly number[]; progress?: number }) {
  const width = Math.max(1, peaks.length) * 3;
  return (
    <svg aria-hidden="true" viewBox={`0 0 ${width} 26`} preserveAspectRatio="none" className="h-7 w-full">
      <path d={`M0 13H${width}`} className="stroke-border-subtle" />
      {peaks.map((peak, index) => {
        const height = Math.max(1, peak * 25);
        return <rect key={index} x={index * 3} y={(26 - height) / 2} width={1.8} height={height} rx={0.6}
          className={(index + 0.5) / peaks.length <= progress ? 'fill-waveform-played' : 'fill-fg-quaternary'} />;
      })}
    </svg>
  );
}

export function WaveformPreview({ source, progress = 0, enabled = true, eager = false }: {
  source: string; progress?: number; enabled?: boolean; eager?: boolean;
}) {
  const node = useRef<HTMLDivElement>(null);
  const loaded = useRef(false);
  const [inView, setInView] = useState(eager);
  const [peaks, setPeaks] = useState<number[]>([]);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (eager || !node.current || inView) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setInView(true);
    });
    observer.observe(node.current);
    return () => observer.disconnect();
  }, [eager, inView]);

  useEffect(() => {
    if ((!inView && !eager) || !enabled || loaded.current) return;
    let active = true;
    decodeQueue = decodeQueue.then(async () => {
      if (!active) return;
      try {
        const bytes = await api.readMediaBuffer?.(source);
        if (!active) return;
        if (!bytes) throw new Error('No indexed media');
        const context = new OfflineAudioContext(1, 1, 24000);
        const audio = await context.decodeAudioData(bytes);
        if (!active) return;
        setPeaks(measurePeaks(Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i))));
      } catch {
        if (!active) return;
        setUnavailable(true);
      }
      loaded.current = true;
    });
    return () => { active = false; };
  }, [eager, enabled, inView, source]);

  return <div ref={node} className="min-h-7">{unavailable
    ? <span className="text-meta text-fg-quaternary">Preview unavailable</span>
    : <Waveform peaks={peaks} progress={progress} />}</div>;
}
