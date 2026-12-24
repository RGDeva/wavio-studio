export type Mode = 'speech' | 'music';
export type Control = 'lock' | 'unlock' | 'mute' | 'allow' | 'remove';
type Op =
  | { kind: 'join' | 'leave' | 'pulse' }
  | { kind: Control | 'reset'; epoch: string }
  | { kind: 'answer' | 'offer'; epoch: string; sdp: string }
  | { kind: 'transport'; clientEventId: string; playing: boolean; position: number };
export interface Snapshot {
  host: boolean;
  paired: boolean;
  locked: boolean;
  muted: boolean;
  epoch: string;
  serverTime: string;
  sdp: string | null;
  transport: null | { versionId: string; seq: number; playing: boolean; position: number; createdAt: string };
}
export type Signal = (body: { roomId: string; sessionId: string; op: Op }) => Promise<Snapshot>;
export interface RoomTransport {
  close(): void;
  mic(enabled: boolean): void;
  follow(enabled: boolean): void;
  control(kind: Control): void;
}
export const constraints = (mode: Mode) => ({
  echoCancellation: mode === 'speech',
  noiseSuppression: mode === 'speech',
  autoGainControl: mode === 'speech',
});
export function targetTime(state: Snapshot, rtt: number, duration: number) {
  const event = state.transport;
  if (!event) return null;
  const elapsed = Date.parse(state.serverTime) - Date.parse(event.createdAt) + rtt / 2;
  return Math.min(duration, event.position + (event.playing ? Math.max(0, elapsed) / 1000 : 0));
}

async function localDescription(peer: RTCPeerConnection) {
  await peer.setLocalDescription();
  if (peer.iceGatheringState !== 'complete')
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        peer.removeEventListener('icegatheringstatechange', check);
        resolve();
      };
      const timer = setTimeout(done, 1600);
      function check() {
        if (peer.iceGatheringState === 'complete') done();
      }
      peer.addEventListener('icegatheringstatechange', check);
    });
  return peer.localDescription!.sdp;
}

export interface LiveStatus {
  connected: boolean;
  paired: boolean;
  muted: boolean;
  locked: boolean;
  drift?: number;
  warning?: string;
}

export function directCall(
  roomId: string,
  versionId: string,
  host: boolean,
  signal: Signal,
  stream: MediaStream,
  player: HTMLAudioElement,
  voice: HTMLAudioElement,
  update: (state: LiveStatus) => void,
  ended: (reason: string) => void,
): RoomTransport {
  const sessionId = crypto.randomUUID();
  const send = (op: Op) => signal({ roomId, sessionId, op });
  let closed = false,
    following = false,
    epoch = '',
    lastSeq = 0;
  let peer: RTCPeerConnection | undefined,
    deadline = 0,
    timer = 0;
  let status: LiveStatus = { connected: false, paired: false, muted: false, locked: false };
  const queue: Op[] = [];
  let clock: RTCDataChannel | undefined;
  let probe = 0;
  let transport: Snapshot['transport'] = null;
  // Peer timing refines only an already-authorized playing event. The
  // channel cannot start playback, change versions or issue commands.
  function attachClock(channel: RTCDataChannel) {
    clock = channel;
    channel.onmessage = ({ data }) => {
      if (
        closed ||
        !following ||
        clock !== channel ||
        channel.readyState !== 'open' ||
        !transport?.playing ||
        transport.versionId !== versionId ||
        typeof data !== 'string' ||
        data.length > 120
      )
        return;
      const [seq, stamp, position] = data.split(':').map(Number);
      if (seq !== transport.seq || !Number.isFinite(stamp)) return;
      if (host) {
        if (!player.paused && !channel.bufferedAmount)
          channel.send([seq, stamp, player.currentTime].join(':'));
      } else if (stamp === probe && position >= 0 && position <= player.duration) {
        const delay = performance.now() - probe;
        probe = 0;
        if (delay < 300) correct(Math.min(player.duration, position + delay / 2000));
      }
    };
  }
  function correct(time: number) {
    status.drift = Math.round((player.currentTime - time) * 1000);
    if (Math.abs(status.drift) > 35) player.currentTime = time;
  }
  const track = stream.getAudioTracks()[0];
  track.enabled = false;
  const mic = (on: boolean) => {
    track.enabled = on && !closed && status.connected && (host || !status.muted);
  };
  const duck = () => {
    voice.volume = player.paused ? 1 : 0.22;
  };
  const share = () => {
    duck();
    if (!host || !following || closed) return;
    const op = {
      kind: 'transport' as const,
      position: player.currentTime,
      playing: !player.paused,
      clientEventId: crypto.randomUUID(),
    };
    const index = queue.findIndex((item) => item.kind === 'transport');
    if (index >= 0) queue[index] = op;
    else queue.push(op);
  };
  const events = ['playing', 'pause', 'seeked'];
  events.forEach((name) => player.addEventListener(name, share));
  duck();
  function disconnect() {
    clock?.close();
    clock = undefined;
    peer?.close();
    peer = undefined;
    voice.srcObject = null;
  }
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    clearTimeout(deadline);
    events.forEach((name) => player.removeEventListener(name, share));
    disconnect();
    stream.getTracks().forEach((t) => t.stop());
    void send({ kind: 'leave' }).catch(() => {});
  }
  function fail(message: string) {
    if (closed) return;
    close();
    ended(message);
  }
  track.onended = () => fail('Microphone disconnected. Rejoin to retry.');
  function sync(state: Snapshot, rtt: number) {
    const event = state.transport;
    transport = event;
    if (
      host ||
      !following ||
      !event ||
      event.seq < lastSeq ||
      event.versionId !== versionId ||
      !Number.isFinite(player.duration)
    )
      return;
    const time = targetTime(state, rtt, player.duration)!;
    lastSeq = event.seq;
    const useClock = event.playing && clock?.readyState === 'open' && !clock.bufferedAmount;
    if (useClock && clock) {
      probe = performance.now();
      clock.send([event.seq, probe].join(':'));
    } else correct(time);
    if (!event.playing || (!useClock && time >= player.duration)) player.pause();
    else if (player.paused)
      void player.play().catch(() => {
        status.warning = 'Press play on the mix to resume.';
      });
  }
  async function negotiate(state: Snapshot) {
    if (!state.paired) return;
    if (!peer) {
      if (!host && !state.sdp) return;
      const pc = new RTCPeerConnection({ iceServers: [] });
      peer = pc;
      if (host) attachClock(pc.createDataChannel('pin-clock'));
      else
        pc.ondatachannel = ({ channel }) => {
          if (peer === pc && channel.label === 'pin-clock' && !clock) attachClock(channel);
        };
      pc.addTrack(track, stream);
      pc.ontrack = (e) => {
        if (pc !== peer || closed || e.track.kind !== 'audio') return;
        voice.srcObject = new MediaStream([e.track]);
        void voice.play().catch(() => {
          status.warning = 'Start voice playback below.';
        });
      };
      if (!host) await pc.setRemoteDescription({ type: 'offer', sdp: state.sdp! });
      const sdp = await localDescription(pc);
      if (!closed) queue.unshift({ kind: host ? 'offer' : 'answer', sdp, epoch });
    } else if (host && state.sdp && !peer.remoteDescription) {
      await peer.setRemoteDescription({ type: 'answer', sdp: state.sdp });
    }
    if (host && peer.connectionState === 'failed') queue.push({ kind: 'reset', epoch });
  }
  function arm() {
    clearTimeout(deadline);
    deadline = window.setTimeout(() => fail('Live access timed out. Rejoin the call.'), 7500);
  }
  async function poll(op: Op, retry = false) {
    const start = performance.now();
    try {
      // Sample when dequeued, not at the previous heartbeat.
      if (!retry && op.kind === 'transport' && op.playing) op.position = player.currentTime;
      const state = await send(op);
      if (closed) return;
      if (state.host !== host || !state.epoch) return fail('Room changed. Rejoin.');
      arm();
      if (epoch !== state.epoch) {
        disconnect();
        epoch = state.epoch;
        mic(false);
      }
      status = {
        ...status,
        paired: state.paired,
        muted: state.muted,
        locked: state.locked,
        connected: peer?.connectionState === 'connected',
      };
      if (!status.connected || (!host && state.muted)) mic(false);
      voice.muted = host && state.muted;
      sync(state, performance.now() - start);
      update(status);
      await negotiate(state);
    } catch (error) {
      if (closed) return;
      const code = (error as { status?: number })?.status;
      if (code === 409 && 'epoch' in op) {
        timer = window.setTimeout(() => void poll({ kind: 'pulse' }), 400);
        return;
      }
      if (code === 0 || (code && code >= 500)) {
        mic(false);
        voice.muted = true;
        update({ ...status, connected: false, warning: 'Reconnecting · microphone off' });
        timer = window.setTimeout(() => void poll(op, true), 600);
        return;
      }
      fail(
        code === 409
          ? 'Host must start first. Check for another active call.'
          : 'Cannot join or continue. Check access, call lock and connection.',
      );
      return;
    }
    if (!closed)
      timer = window.setTimeout(() => void poll(queue.shift() ?? { kind: 'pulse' }), queue.length ? 0 : 400);
  }
  arm();
  void poll({ kind: 'join' });
  return {
    close,
    mic,
    follow(on) {
      if (host && !on)
        queue.push({
          kind: 'transport',
          position: player.currentTime,
          playing: false,
          clientEventId: crypto.randomUUID(),
        });
      following = on;
      if (on) share();
      else status.drift = undefined;
    },
    control(kind) {
      if (host && queue.length < 8) queue.push({ kind, epoch });
    },
  };
}
