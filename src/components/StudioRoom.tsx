import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronDown, ChevronUp, MessageCircle, Share2, X, Zap } from 'lucide-react';
import { api } from '../lib/api';
import { applyPage, roomCode, RoomError, type Room } from '../lib/room';
import { request } from '../lib/roomClient';
import type { Project } from '../types';
import type { DetailFile } from '../lib/projectDetailView';
import { Button } from './ui/Button';
import { Input } from './ui/Input';
import { RoomThread } from './RoomThread';
import { ShareSheet, checkpoints, type Checkpoint } from './ShareSheet';

interface Props {
  project: Project; files: DetailFile[]; fallbackSync: () => void; syncing: boolean;
}
export function StudioRoom(props: Props) {
  return <RoomEntry local={props}/>;
}

export function RoomEntry({local}: {local?: Props}) {
  const [account,setAccount] = useState('');
  useEffect(() => {
    const change = (value: unknown) => setAccount((value as {accountId:string})?.accountId || 'signed-out');
    api.on('auth:account', change);
    return () => api.off('auth:account', change);
  }, []);
  return <Workspace key={account + ':' + (local?.project.id ?? 'shared')} local={local}/>;
}

function Workspace({local}: {local?: Props}) {
  const project = local?.project;
  const [mode,setMode] = useState<'studio'|'compact'|'expanded'>('studio');
  const [share,setShare] = useState(false);
  const [code,setCode] = useState('');
  const [roomId,setRoomId] = useState('');
  const [room,setRoom] = useState<Room | null>(null);
  const [bound,setBound] = useState(false);
  const [connection,setConnection] = useState('Not joined');
  const [checkpoint,setCheckpoint] = useState<Checkpoint>();
  const [saving,setSaving] = useState(false);
  const [error,setError] = useState('');
  const companion = mode !== 'studio';
  const connected = connection === 'Connected';
  const expand = mode === 'expanded';
  const commandRoomId = bound && connected && room?.isHost && project?.cloud_id === room.projectId ? room.roomId : null;
  const commandVersionId = commandRoomId ? room?.versionId : null;
  useEffect(() => {
    if (!commandRoomId || !commandVersionId || !project?.id) return;
    void api.room?.agentContext?.({ projectId: project.id, roomId: commandRoomId, versionId: commandVersionId });
    window.dispatchEvent(new CustomEvent('wavi:room-command-project', { detail: project.id }));
    return () => {
      void api.room?.agentContext?.(null);
      window.dispatchEvent(new CustomEvent('wavi:room-command-project', { detail: '' }));
    };
  }, [commandRoomId, commandVersionId, project?.id]);
  useEffect(() => {
    if (!project || !checkpoints.getCheckpoint) return;
    let active = true;
    const refresh = async () => {
      try { const result = await checkpoints.getCheckpoint!(project.id); if (active) setCheckpoint(result); }
      catch { if (active) setCheckpoint(undefined); }
    };
    void refresh();
    const timer = setInterval(refresh,2000);
    return () => { active = false; clearInterval(timer); };
  }, [project?.id, local?.files]);
  async function sync() {
    if (!project || !local) return;
    if (!checkpoints.saveCheckpoint) return local.fallbackSync();
    setSaving(true); setError('');
    try { setCheckpoint(await checkpoints.saveCheckpoint(project.id)); }
    catch { setError('Checkpoint not confirmed. Try again.'); }
    finally { setSaving(false); }
  }
  useEffect(() => {
    if (!roomId) return;
    let active = true, timer: ReturnType<typeof setTimeout>;
    let current: Room | null = null;
    async function poll() {
      try {
        const page = await request<Room>('sync',{roomId,after:current?.nextAfter ?? 0});
        if (!active) return;
        current = applyPage(current,page,roomId);
        setRoom(current); setConnection('Connected');
      } catch (e) {
        if (!active) return;
        if (e instanceof RoomError && (!e.status || e.status >= 500)) setConnection('Waiting for connection');
        else {
          setRoom(null); setBound(false); setRoomId('');
          setConnection(e instanceof Error ? e.message : 'Cannot join'); return;
        }
      }
      timer = setTimeout(poll,500);
    }
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [roomId]);
  function join(id:string) {
    setRoom(null); setBound(false); setRoomId(id); setCode(''); setConnection(id ? 'Connecting…' : 'Not joined');
  }
  useEffect(() => () => { void api.room?.size('studio'); }, []);
  async function resize(next: typeof mode) {
    try {
      if (!api.room) throw new Error();
      await api.room.size(next); setMode(next); setError('');
    } catch { setError('Exit full screen to open the companion.'); }
  }
  return <>
    {local && <Button onClick={sync} loading={saving || local.syncing} title="Save a private checkpoint. This does not render a mix."><Zap/>Sync changes</Button>}
    {checkpoint && <span className="text-xs text-fg-secondary">{{none:'No checkpoint',saved:'Saved locally',queued:'Queued',syncing:'Syncing',synced:'Synced',retry:'Retry'}[checkpoint.state]}
      {checkpoint.render === 'stale' ? ' · Local render out of date' : checkpoint.render === 'missing' ? ' · Local render unverified' : ' · Local render detected'}</span>}
    <Button onClick={() => resize('expanded')}><MessageCircle/>{local ? 'Room' : roomId ? 'Resume Room' : 'Join Room'}</Button>
    {local && <Button onClick={() => setShare(true)}><Share2/>Share</Button>}
    {error && <span role="alert" className="text-xs">{error}</span>}
    <Dialog.Root open={companion} onOpenChange={open => { if (!open) void resize('studio'); }}>
      <Dialog.Portal>
        <Dialog.Content aria-describedby={undefined} className="fixed inset-0 z-[80] flex flex-col bg-surface pt-7 text-fg" onOpenAutoFocus={e => e.preventDefault()}>
          <div className="titlebar-drag absolute inset-x-0 top-0 h-7"/>
          <header className="titlebar-drag flex h-14 shrink-0 items-center gap-2 border-b border-border-subtle px-3">
            <div className="min-w-0 flex-1"><Dialog.Title className="truncate text-sm font-semibold">{project?.project_name ?? (room ? 'Shared mix · v' + room.versionNumber : 'Join Room')}</Dialog.Title>
              <p role="status" className={connected ? 'text-meta text-primary' : 'text-meta text-fg-tertiary'}>{connection}</p></div>
            <Button className="titlebar-no-drag" onClick={() => resize(expand ? 'compact' : 'expanded')}>Room {expand ? <ChevronDown/> : <ChevronUp/>}</Button>
            {expand && <>{local && <Button size="icon" variant="ghost" aria-label="Share" className="titlebar-no-drag" onClick={() => setShare(true)}><Share2/></Button>}
              <Button size="icon" variant="ghost" className="titlebar-no-drag" aria-label="Return to Studio" onClick={() => resize('studio')}><X/></Button></>}
          </header>
          <div className={expand ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
            {room && (!project || bound) ? <RoomThread key={roomId} room={room} project={project} files={local?.files} connected={connected} expanded={expand}/> :
              <section className="m-4 space-y-3 text-sm">
                {!roomId ? <><p>Join with an invite</p><Input aria-label="Room link" className="w-full" placeholder="Paste Room link or ID" value={code} onChange={e => setCode(e.target.value)}/>
                  <Button variant="primary" disabled={!roomCode(code)} onClick={() => join(roomCode(code)!)}>Join Room</Button>
                  {local && <Button variant="ghost" onClick={() => setShare(true)}>Share a mix</Button>}</> : room && project && <>
                  <p>Bind mix v{room.versionNumber} to this local session?</p>
                  <p className="break-all text-xs text-fg-secondary">{project.file_path}</p>
                  <p className="text-xs">{room.participants.map(p => p.name + (p.isHost ? ' · host' : '')).join(', ')}</p>
                  {room.isHost && room.projectId !== project.cloud_id ? <p>Open the matching project in Studio.</p> :
                    <Button variant="primary" disabled={!connected} onClick={() => setBound(true)}>Bind this session</Button>}
                </>}
              </section>}
            {roomId && <button className="py-1 text-meta text-fg-tertiary" onClick={() => join('')}>Leave Room</button>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
    {local && <ShareSheet open={share} close={() => setShare(false)} project={local.project} files={local.files} room={room} checkpoint={checkpoint}
      onRoom={id => { join(id); if (id) { setShare(false); void resize('expanded'); } }}/>}
  </>;
}
