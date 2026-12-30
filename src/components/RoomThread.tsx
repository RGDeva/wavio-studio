import { Arrival } from './Arrival';
import { useState, useEffect, useRef } from 'react';
import { Send, Play, Check, Reply } from 'lucide-react';
import { api } from '../lib/api';
import { RoomError, bar, clock, readTime, roomActions, type Room, type RoomEvent } from '../lib/room';
import { request, audioUrl, type AudioData } from '../lib/roomClient';
import type { Project } from '../types';
import type { DetailFile } from '../lib/projectDetailView';
import { Button } from './ui/Button';
import { Input } from './ui/Input';
import { LiveCall } from './LiveCall';
import { LocalTake } from './LocalTake';
import type { Take } from '../lib/roomTake';

export function RoomThread({ room, project, files = [], connected, expanded = true }: {
  expanded?: boolean;
  room: Room; project?: Project; files?: DetailFile[]; connected: boolean;
}) {
  const [body,setBody] = useState('');
  const [track,setTrack] = useState('Mix');
  const [stamp,setStamp] = useState<string | null>(null);
  const [position,setPosition] = useState(0);
  const [reply,setReply] = useState<RoomEvent>();
  const [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState<React.ReactNode>('');
  const [bpm,setBpm] = useState<number | null>(null);
  const [tempo,setTempo] = useState('');
  const [mapping,setMapping] = useState(false);
  const [confirm,setConfirm] = useState<{id:string; modified:number}>();
  const [mix,setMix] = useState('');
  const [variation,setVariation] = useState<{id:string;url:string}>();
  const [audition,setAudition] = useState(false);
  const [heardVariation,setHeardVariation] = useState('');
  const [contribution,setContribution] = useState('');
  const [take,setTake] = useState<Take>();
  const [calling,setCalling] = useState(false);
  const [recording,setRecording] = useState(false);
  const [loading,setLoading] = useState(true);
  const comment = useRef<HTMLInputElement>(null);
  const player = useRef<HTMLAudioElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  const pending = useRef<{key:string;id:string}>();
  const {roomId,versionId,events} = room;
  const seconds = stamp === null ? position : readTime(stamp);
  const { canAccept, canResolve } = roomActions(room, connected);
  const returnable = files.filter(file => file.sync_status === 'synced' && file.cloud_asset_id && /[.]wav$/i.test(file.file_name));
  const isFl = !!project && /[.]flp$/i.test(project.file_path);
  const canSeek = project && room.isHost && room.projectId === project.cloud_id && (isFl || (bpm && /[.]als$/i.test(project.file_path)));
  useEffect(() => {
    let active = true;
    let url = '';
    request<AudioData>('media',{roomId}).then(data => {
      if (active) setMix(url = audioUrl(data,room.mix.sha256));
    }).catch(() => { if (active) setNotice('Pinned mix unavailable. Rejoin to retry.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; URL.revokeObjectURL(url); };
  }, [roomId,room.mix.sha256]);
  useEffect(() => () => { if (variation) URL.revokeObjectURL(variation.url); }, [variation]);
  useEffect(() => { if (thread.current) thread.current.scrollTop = thread.current.scrollHeight; }, [events.length]);

  async function run(work: () => Promise<void>) {
    setBusy(true); setNotice('');
    try { await work(); } catch (e) { setNotice(e instanceof RoomError ? e.message : 'Action not confirmed. Check the thread before retrying.'); }
    finally { setBusy(false); }
  }
  async function post(action:string, values:Record<string,unknown>) {
    const key = JSON.stringify([action,values]);
    if (pending.current?.key !== key) pending.current = { key, id: crypto.randomUUID() };
    const data = await request<{event:RoomEvent}>(action,{roomId,clientEventId:pending.current.id,...values});
    if (!data.event?.id) throw new Error('Not confirmed. Check the thread.');
    pending.current = undefined;
  }
  const play = (at:number) => {
    if (!player.current || !mix) return;
    if (audition) {
      setAudition(false);
      player.current.src = mix;
    }
    player.current.currentTime = at;
    void player.current.play().catch(() => setNotice('Cannot play this audio.'));
  };
  const seek = (id:string, modified?:number) => run(async () => {
    if (!project || !canSeek) return;
    setConfirm(undefined);
    player.current?.pause();
    const result = await api.room!.seek(project.id,versionId,id,modified);
    if (result.status === 'changed' && result.changed !== undefined) setConfirm({id,modified:result.changed});
    else if (result.status === 'seek_verified') setNotice(<Arrival kind="note" key={id}>{result.target === 'fl_studio' ? 'FL Studio' : 'Live'} confirmed playback</Arrival>);
    else setNotice(result.status === 'opened_player' ? 'Opened pinned review player' :
      result.status === 'denied' ? 'Review access unavailable' : 'DAW playback unconfirmed. Use Play here for the pinned mix.');
  });
  const swap = (next:boolean, url:string) => {
    const el = player.current;
    if (!el) return;
    const at = el.currentTime, playing = !el.paused;
    setAudition(next);
    el.src = url;
    el.currentTime = at;
    if (playing) void el.play().catch(() => setNotice('Press play to resume.'));
  };
  return <>
    <section className="max-h-[50%] overflow-y-auto space-y-1 border-b border-border-subtle px-4 py-2 text-xs text-fg-secondary">
      <div className="truncate">Mix v{room.versionNumber} · {room.participants.map(p => p.name + (p.isHost ? ' (host)' : '')).join(', ')}</div>
      {mix ? <audio className="h-8 w-full" ref={player} src={audition ? variation?.url : mix} controls controlsList="nodownload"
        onPlaying={e => { if (variation && e.currentTarget.src === variation.url) setHeardVariation(variation.id); }}
        onTimeUpdate={e => setPosition(e.currentTarget.currentTime)} /> : loading ? 'Loading pinned mix…' : 'Mix unavailable'}
      {expanded && mix && !audition && !recording && !take && <LiveCall roomId={roomId} versionId={versionId} host={room.isHost} player={player}
        signal={body=>request('live',body)} onActive={setCalling}/>}
      {mix && !audition && !calling && room.canContribute && project && <LocalTake player={player} onActive={setRecording} onTake={setTake} expanded={expanded}/>}
      {!project ? <p>Pinned player · No local DAW bound</p> : mapping ? <form onSubmit={e => {
        e.preventDefault(); setBpm(Number(tempo)); setMapping(false);
      }}>
        <p>Confirm constant 4/4 and zero offset from the session.</p>
        <div className="flex gap-1 pt-1">
          <Input type="number" min="1" max="999" step="any" required value={tempo} placeholder="BPM" aria-label="BPM" className="h-7 w-24" onChange={e => setTempo(e.target.value)}/>
          <Button size="compact">Confirm</Button><Button type="button" size="compact" variant="ghost" onClick={() => setMapping(false)}>Cancel</Button>
        </div>
      </form> : <button className="text-primary" onClick={() => {
        if (bpm) { setBpm(null); setConfirm(undefined); } else setMapping(true);
      }}>{bpm ? bpm + ' BPM · 4/4 · Clear mapping' : 'Verify bar mapping'}</button>}
    </section>
    <div ref={thread} className="min-h-0 flex-1 overflow-y-auto px-4 divide-y divide-border-subtle">
      {!events.some(e => ['note','variation'].includes(e.type)) && <p className="py-8 text-center text-xs text-fg-tertiary">Start a conversation on this mix.</p>}
      {events.map(e => {
        const related = events.filter(r => r.targetId === e.id);
        if (e.type === 'variation') {
          const accepted = related.some(r => r.type === 'accept');
          return <article key={e.id} className="space-y-2 py-3 text-xs">
            <p className="font-medium">{e.track} update {accepted ? 'accepted' : 'available'}</p>
            {e.take && <p>Take at {e.take.position.toFixed(3)} s · reported latency {e.take.latencyMs} ms · manual placement</p>}
            <p className="text-fg-secondary" title={e.sha256}>{e.author} · v{e.contributed ? room.versionNumber : e.versionNumber} · {e.origin} · {e.sampleRate} Hz · {e.durationSeconds}s</p>
            {variation?.id !== e.id ? <Button disabled={!connected || busy || !mix} onClick={() => run(async () => {
              const data = await request<AudioData>('media',{roomId,targetId:e.id});
              const url = audioUrl(data,e.sha256 ?? '');
              if (audition) swap(false,mix);
              setVariation({id:e.id,url});
            })}>{busy ? 'Transferring…' : 'Load preview'}</Button> : <div className="flex flex-wrap gap-1">
              <Button size="compact" onClick={() => swap(false,mix)}>A · Mix</Button>
              <Button size="compact" disabled={recording || !!take || calling} onClick={() => swap(true,variation.url)}>B · Verified WAV</Button>
              {canAccept && room.isHost === (e.contributed === true) && !accepted && <Button size="compact" disabled={busy || heardVariation !== e.id} onClick={() => run(() => post('accept',{targetId:e.id}))}>Accept</Button>}
              {accepted && <a className="py-1 text-primary" download={e.fileName || 'Harmony.wav'} href={variation.url}>Save WAV for manual placement</a>}
            </div>}
          </article>;
        }
        if (e.type !== 'note' || e.timestampSeconds === undefined) return null;
        const at = e.timestampSeconds;
        const resolved = related.some(r => r.type === 'resolve');
        return <article key={e.id} className="space-y-1 py-3">
          <div className="text-xs text-fg-secondary">{e.author} · {e.track || 'Mix'} · {clock(at)}{bar(at,bpm)}</div>
          <p className="break-words text-sm">{e.text}</p>
          {related.filter(r => r.type === 'reply').map(r => <p key={r.id} className="break-words border-l border-border pl-2 text-xs">{r.author} · {r.text}</p>)}
          <div className="flex flex-wrap gap-1">
            {canSeek && <Button size="compact" variant="primary" disabled={busy || !connected} onClick={() => seek(e.id)}>{isFl ? 'Play in FL Studio' : 'Play in Live'}</Button>}
            <Button size="compact" variant="ghost" disabled={!mix} onClick={() => play(at)}><Play/>Play here</Button>
            {resolved ? <span className="text-xs text-primary">Resolved</span> : <>
              <Button size="compact" variant="ghost" onClick={() => { setReply(e); comment.current?.focus(); }}><Reply/>Reply</Button>
              {canResolve && <Button size="compact" variant="ghost" disabled={busy || !connected} onClick={() => run(() => post('resolve',{targetId:e.id}))}><Check/>Resolve</Button>}
            </>}
          </div>
        </article>;
      })}
    </div>
    {room.canContribute === true && <div className="flex flex-wrap gap-2 border-t border-border p-3">
      <select className="min-w-0 flex-1 bg-layer-2" aria-label="Synced harmony WAV" value={contribution} onChange={event => setContribution(event.target.value)}>
        <option value="">Choose a synced WAV from this local project</option>
        {returnable.map(file => <option key={file.id} value={file.cloud_asset_id!}>{file.file_name}</option>)}
      </select>
      <Button size="compact" disabled={!connected || busy || !returnable.some(file => file.cloud_asset_id === contribution)}
        onClick={() => void run(async () => {
          await post('contribute', { versionId, assetId: contribution, track: 'Harmony', take });
          setContribution('');
          setNotice('Harmony returned to the pinned Room.');
        })}>{take ? 'Return matching take' : 'Return harmony'}</Button>
    </div>}
    <form className="space-y-2 border-t border-border bg-layer-2 p-3 text-xs" onSubmit={event => {
      event.preventDefault();
      if (busy) return;
      comment.current?.focus();
      const time = stamp === null ? player.current?.currentTime ?? 0 : seconds;
      void run(async () => {
        if (reply) await post('reply',{targetId:reply.id,text:body.trim()});
        else await post('note',{timestampSeconds:time,text:body.trim(),...(track !== 'Mix' && {track})});
        setReply(undefined); setBody(''); setStamp(null);
      });
    }}>
      {confirm && <div>Set changed or publish time unknown. <Button type="button" disabled={busy || !connected || !bpm} onClick={() => seek(confirm.id,confirm.modified)}>Play anyway</Button> <button type="button" onClick={() => setConfirm(undefined)}>Cancel</button></div>}
      {notice && <p role="status">{notice}</p>}
      {reply ? <button type="button" onClick={() => { setReply(undefined); comment.current?.focus(); }}>Reply to {reply.author} · Cancel</button> : <div className="flex items-center gap-2">
        <Input className="h-7 w-20 px-2 font-mono text-xs" aria-label="Time m:ss" value={stamp ?? clock(position)} onChange={e => setStamp(e.target.value)} />
        {stamp !== null ? <button type="button" onClick={() => setStamp(null)}>Follow player</button> : <span>Player</span>}
        <span>{Number.isFinite(seconds) && bar(seconds,bpm)}</span>
        <select className="ml-auto bg-layer-2" aria-label="Track label" value={track} onChange={e => setTrack(e.target.value)}>{['Mix','Lead','Harmony','Bass','Drums','Vocals'].map(t => <option key={t}>{t}</option>)}</select>
      </div>}
      <div className="flex items-center gap-2"><Input ref={comment} readOnly={busy} className="flex-1" aria-label="Comment" placeholder="Add a note…" value={body} onChange={e => setBody(e.target.value)} />
        <Button variant="primary" aria-label="Send" disabled={busy || !connected || !body.trim() || (!reply && (!Number.isFinite(seconds) || (!mix && !stamp)))}><Send/></Button></div>
    </form>
  </>;
}
