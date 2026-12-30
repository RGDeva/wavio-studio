import { useEffect, useRef, useState } from 'react';
import { constraints } from '../lib/liveRoom';
import { Arrival } from './Arrival';
import { takeWav, type Take } from '../lib/roomTake';

export function LocalTake({
  player,
  onActive,
  onTake,
  expanded,
}: {
  player: { readonly current: HTMLAudioElement | null };
  onActive: (on: boolean) => void;
  onTake: (take?: Take) => void;
  expanded: boolean;
}) {
  const [latency, setLatency] = useState('');
  const [url, setUrl] = useState('');
  const [state, setState] = useState<'idle' | 'starting' | 'waiting' | 'recording' | 'saving'>('idle');
  const [notice, setNotice] = useState('');
  const cleanup = useRef<() => void>();
  const stop = useRef<() => void>();
  useEffect(() => {
    if (!expanded && (state === 'waiting' || state === 'recording')) stop.current?.();
    if (!expanded && state === 'starting') {
      cleanup.current?.();
      onActive(false);
      setState('idle');
    }
  }, [expanded, state, onActive]);
  useEffect(
    () => () => {
      cleanup.current?.();
      onActive(false);
    },
    [onActive],
  );
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );
  async function record() {
    const mix = player.current;
    if (!mix || mix.paused) {
      setNotice('Play the pinned mix first.');
      return;
    }
    setState('starting');
    onActive(true);
    setNotice('');
    let ended = false;
    let stream: MediaStream | undefined, ctx: AudioContext | undefined;
    let node: AudioWorkletNode | undefined;
    let inputTimeout: number | undefined;
    const chunks: Float32Array[] = [];
    let count = 0,
      position = 0;
    function release() {
      window.clearTimeout(inputTimeout);
      stop.current = undefined;
      if (stream) stream.getAudioTracks().forEach((track) => { track.onended = null; });
      stream?.getTracks().forEach((t) => t.stop());
      if (node) node.port.onmessage = null;
      node?.port.close();
      node?.disconnect();
      if (ctx && ctx.state !== 'closed') void ctx.close();
      mix?.removeEventListener('pause', finish);
      mix?.removeEventListener('seeking', finish);
    }
    function finish() {
      if (ended || !ctx) return;
      const rate = ctx.sampleRate;
      release();
      if (!count) {
        ended = true;
        setState('idle');
        onActive(false);
        setNotice('Stopped before microphone audio arrived. Wait for Recording before performing.');
        return;
      }
      setState('saving');
      void save(rate);
    }
    async function save(rate: number) {
      try {
        const data = takeWav(chunks, rate);
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
        if (ended) return;
        setUrl(URL.createObjectURL(new Blob([data], { type: 'audio/wav' })));
        onTake({
          position,
          latencyMs: Number(latency),
          digest: Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join(''),
        });
        setNotice(`Local take at ${position.toFixed(3)} s · manual placement. Save into your watched project, then select the synced WAV below. Keep this Room open.`);
      } catch {
        if (!ended) setNotice('No usable audio. Try again.');
      } finally {
        if (!ended) {
          ended = true;
          setState('idle');
          onActive(false);
        }
      }
    }
    cleanup.current = () => {
      ended = true;
      release();
    };
    try {
      ctx = new AudioContext();
      await ctx.audioWorklet.addModule(new URL('roomCapture.js', document.baseURI));
      if (ended) return;
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { ...constraints('music'), channelCount: 1 },
      });
      if (ended) {
        release();
        return;
      }
      if (mix.paused || ctx.state !== 'running') throw new Error();
      node = new AudioWorkletNode(ctx, 'room-capture', { numberOfOutputs: 0 });
      node.port.onmessage = ({ data }: { data: Float32Array }) => {
        if (ended || !data.length) return;
        if ((count + data.length) * 4 + 44 > 64 * 1024 * 1024) {
          finish();
          return;
        }
        chunks.push(data);
        if (!count) {
          window.clearTimeout(inputTimeout);
          position = mix.currentTime;
          setState('recording');
        }
        count += data.length;
      };
      ctx.createMediaStreamSource(stream).connect(node);
      mix.addEventListener('pause', finish);
      mix.addEventListener('seeking', finish);
      stream.getAudioTracks()[0].onended = finish;
      stop.current = finish;
      inputTimeout = window.setTimeout(finish, 8000);
      setState('waiting');
    } catch {
      release();
      if (!ended) {
        setState('idle');
        onActive(false);
        setNotice('Check microphone permission and mix playback.');
      }
    }
  }
  return (
    <div className="space-y-1">
      {url ? (
        <>
          <a href={url} download="Harmony.wav" className="underline">
            Save local WAV
          </a>{' '}
          <button
            onClick={() => {
              setUrl('');
              onTake(undefined);
              setNotice('');
            }}
          >
            Discard take
          </button>
        </>
      ) : state === 'idle' ? (
        <>
          <label>
            Measured latency (ms){' '}
            <input
              className="w-16"
              type="number"
              min="0"
              max="5000"
              value={latency}
              onChange={(e) => setLatency(e.target.value)}
            />
          </label>
          <button disabled={!latency || Number(latency) < 0 || Number(latency) > 5000} onClick={record}>
            Record local mic only
          </button>
        </>
      ) : state === 'waiting' ? (
        <span>Waiting for mic audio… <button onClick={() => stop.current?.()}>Cancel</button></span>
      ) : state === 'recording' ? (
        <button onClick={() => stop.current?.()}>Recording · Stop take</button>
      ) : (
        <span>{state === 'saving' ? 'Encoding WAV…' : 'Opening mic…'}</span>
      )}
      <p role="status">
        {url && state === 'idle' ? <Arrival kind="take">{notice}</Arrival>
          : notice || 'Headphones recommended. Play the mix before recording. Stops on pause, seek or 64 MiB.'}
      </p>
    </div>
  );
}
