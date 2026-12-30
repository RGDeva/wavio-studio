import { useRef, useState, useEffect } from 'react';
import {
  constraints,
  directCall,
  type LiveStatus,
  type Mode,
  type Signal,
  type RoomTransport,
} from '../lib/liveRoom';

interface Props {
  roomId: string;
  versionId: string;
  host: boolean;
  signal: Signal;
  player: { readonly current: HTMLAudioElement | null };
  onActive?: (active: boolean) => void;
}
export function LiveCall({ roomId, versionId, host, signal, player, onActive }: Props) {
  const voice = useRef<HTMLAudioElement>(null);
  const call = useRef<RoomTransport>();
  const attempt = useRef(0);
  const [mode, setMode] = useState<Mode>('speech');
  const [error, setError] = useState('');
  const [status, setStatus] = useState<LiveStatus>();
  const [busy, setBusy] = useState(false);
  const [follow, setFollow] = useState(false);
  const [mic, setMic] = useState(false);
  useEffect(
    () => () => {
      attempt.current++;
      call.current?.close();
      onActive?.(false);
    },
    [roomId, versionId, onActive],
  );
  function leave(reason = '') {
    attempt.current++;
    call.current?.close();
    call.current = undefined;
    setStatus(undefined);
    setError(reason);
    setBusy(false);
    setFollow(false);
    setMic(false);
    onActive?.(false);
  }
  async function join() {
    const id = ++attempt.current;
    setBusy(true);
    setError('');
    onActive?.(true);
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: constraints(mode), video: false });
      if (id !== attempt.current || !player.current || !voice.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const track = stream.getAudioTracks()[0];
      call.current = directCall(
        roomId,
        versionId,
        host,
        signal,
        stream,
        player.current,
        voice.current,
        (state) => {
          setStatus({ ...state });
          setMic(track.enabled);
          setBusy(false);
        },
        leave,
      );
    } catch {
      stream?.getTracks().forEach((t) => t.stop());
      if (id === attempt.current)
        leave('Microphone unavailable. Allow access or use the pinned player without voice.');
    }
  }
  return (
    <section aria-label="Live call" className="my-2 space-y-2 rounded-xl border p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <strong>Live Room</strong>
        <span role="status">
          {status
            ? status.connected
              ? 'Voice connected'
              : status.paired
                ? 'Connecting voice…'
                : 'Waiting for guest'
            : busy
              ? 'Joining…'
              : 'Two-person audio'}
        </span>
        {status?.drift != null && <span>Mix offset {status.drift} ms</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2 [&>button]:min-h-11 [&>button]:rounded-lg [&>button]:border [&>button]:px-3 [&>button:disabled]:opacity-50">
        {!busy && !status && (
          <>
            <select
              aria-label="Microphone mode"
              value={mode}
              onChange={(e) => setMode(e.target.value as Mode)}
            >
              <option value="speech">Speech</option>
              <option value="music">Music · headphones</option>
            </select>
            <button onClick={join}>{host ? 'Start' : 'Join'} muted</button>
          </>
        )}
        {status && (
          <>
            <button
              disabled={!status.connected || (!host && status.muted)}
              onClick={() => {
                call.current?.mic(!mic);
                setMic(!mic);
              }}
            >
              {!host && status.muted ? 'Muted by host' : mic ? 'Mute me' : 'Unmute me'}
            </button>
            <label>
              <input
                type="checkbox"
                checked={follow}
                onChange={(e) => {
                  setFollow(e.target.checked);
                  call.current?.follow(e.target.checked);
                }}
              />{' '}
              {host ? 'Share my playhead' : 'Follow host'}
            </label>
            {host && (
              <>
                <button onClick={() => call.current?.control(status.locked ? 'unlock' : 'lock')}>
                  {status.locked ? 'Unlock' : 'Lock'} call
                </button>
                {status.paired && (
                  <>
                    <button onClick={() => call.current?.control(status.muted ? 'allow' : 'mute')}>
                      {status.muted ? 'Allow guest mic' : 'Mute guest'}
                    </button>
                    <button onClick={() => call.current?.control('remove')}>Remove guest &amp; lock</button>
                  </>
                )}
              </>
            )}
          </>
        )}
        {(busy || status) && <button onClick={() => leave()}>Leave call</button>}
      </div>
      <p>Direct connection shares network addresses. No call recording.</p>
      {(error || status?.warning) && <p role="alert">{error || status?.warning}</p>}
      <audio
        ref={voice}
        autoPlay
        aria-label="Remote voice"
        controls={!!status?.warning}
        className="w-full h-8"
      />
    </section>
  );
}
