import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Copy, X } from 'lucide-react';
import { api } from '../lib/api';
import { RoomError, roomCode, type Room, type RoomEvent } from '../lib/room';
import { request, audioUrl, type AudioData } from '../lib/roomClient';
import type { Project } from '../types';
import type { DetailFile } from '../lib/projectDetailView';
import { Button } from './ui/Button';

type Scope = 'room' | 'review' | 'release';
type Draft = {scope:Scope;identifier:string;versionId?:string;role:'view'|'comment';canContribute:boolean;allowDownload?:boolean};
export type Checkpoint = {state:'none'|'saved'|'queued'|'syncing'|'synced'|'retry';render:'missing'|'stale'|'current';modifiedAt:string|null};
export const checkpoints = api.project as {
  getCheckpoint?(id:string):Promise<Checkpoint>;
  saveCheckpoint?(id:string):Promise<Checkpoint>;
  getInviteDraft?(id:string):Promise<Draft|null>;
  saveInviteDraft?(id:string,draft:Draft|null):Promise<void>;
};
type Link = {scope:Scope;id:string;url:string;version:number;roomId?:string};
type Preview = {url:string;assetId:string;sha256:string;roomId:string;versionId:string};
interface Props {
  open:boolean; close:()=>void; project:Project; files:DetailFile[]; room:Room|null;
  checkpoint?:Checkpoint; onRoom:(id:string)=>void;
}
const descriptions = {
  room:'Accepted project collaborators can join, comment and accept changes. Invite them under Collaborators first.',
  review:'Private mix pinned to this version. Invited reviewers can leave timed comments.',
  release:'Anyone with the link can listen to the approved mix only. No notes, stems or project files.',
};
const select = 'w-full rounded-lg border border-border bg-layer-2 px-3 py-2 text-xs';
export function ShareSheet({open,close,project,files,room,checkpoint,onRoom}:Props) {
  const [scope,setScope] = useState<Scope>('room');
  const [versions,setVersions] = useState<{versionId:string;versionNumber:number}[]>([]);
  const [selected,setSelected] = useState('');
  const [asset,setAsset] = useState('');
  const [download,setDownload] = useState(false);
  const [links,setLinks] = useState<Link[]>([]);
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState('');
  const [preview,setPreview] = useState<Preview>();
  const [heard,setHeard] = useState(false);
  const [approval,setApproval] = useState('');
  const [loaded,setLoaded] = useState(false);
  const [online,setOnline] = useState(navigator.onLine);
  const pending = useRef(new Map<string,string>());
  const version = versions.find(v => v.versionId === selected);
  const host = room?.isHost && project.cloud_id === room.projectId ? room : null;
  const roomId = host?.roomId;
  const projectId = project.cloud_id;
  const candidates = files.filter(f => f.cloud_asset_id && f.sync_status === 'synced' && /[.]wav$/i.test(f.file_name));
  const validPreview = preview && preview.roomId === roomId && preview.versionId === selected ? preview : null;
  useEffect(() => {
    const refresh = () => setOnline(navigator.onLine);
    window.addEventListener('online',refresh); window.addEventListener('offline',refresh);
    return () => { window.removeEventListener('online',refresh); window.removeEventListener('offline',refresh); };
  },[]);
  useEffect(() => {
    if (!open) return;
    let active = true;
    async function load() {
      const draft = await checkpoints.getInviteDraft?.(project.id).catch(() => null);
      if (!active) return;
      if (draft) {
        setScope(draft.scope); setDownload(!!draft.allowDownload); setSelected(draft.versionId ?? '');
        setMessage('Saved draft · confirm before sharing');
      }
      setLoaded(true);
      const result = await api.review.listNotes(project.id).catch(() => null);
      if (!active || result?.status !== 'ok') return;
      const list = result.versions.map(({versionId,versionNumber}) => ({versionId,versionNumber})).sort((a,b) => b.versionNumber - a.versionNumber);
      setVersions(list); setSelected(id => id || list[0]?.versionId || '');
    }
    void load();
    return () => { active = false; };
  },[open,project.id,online]);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.url); },[preview]);
  useEffect(() => { setPreview(undefined); setHeard(false); setApproval(''); },[selected,roomId,open,scope]);
  async function saveDraft() {
    if (!checkpoints.saveInviteDraft || !checkpoints.saveCheckpoint) throw new Error('Private checkpoint support unavailable.');
    await checkpoints.saveInviteDraft(project.id,{scope,identifier:project.project_name,versionId:selected || undefined,
      canContribute:scope === 'room',role:scope === 'release' ? 'view' : 'comment',allowDownload:scope === 'review' && download});
    await checkpoints.saveCheckpoint(project.id);
    setMessage('Waiting for connection · draft saved. Confirm online to share.');
  }
  async function run(work:()=>Promise<void>,draft=false) {
    setMessage(''); setBusy(true);
    try {
      if (draft && !online) return await saveDraft();
      try { await work(); }
      catch (e) { if (draft && e instanceof RoomError && !e.status) await saveDraft(); else throw e; }
    } catch (e) { setMessage(e instanceof Error ? e.message : 'Could not confirm this action.'); }
    finally { setBusy(false); }
  }
  async function mutate<T>(action:string,values:Record<string,unknown>) {
    const key = JSON.stringify([action,values]);
    const clientEventId = pending.current.get(key) ?? crypto.randomUUID();
    pending.current.set(key,clientEventId);
    const result = await request<T>(action,{...values,clientEventId});
    pending.current.delete(key);
    return result;
  }
  function record(id:string,url:string) {
    if (!id || !version || !url || (scope !== 'room' && !/^https?:/.test(url))) throw new Error('Link not confirmed.');
    setLinks(old => [{id,url,scope,version:version.versionNumber,roomId},...old.filter(l => l.id !== id)]);
    void checkpoints.saveInviteDraft?.(project.id,null).catch(() => setMessage('Link created. Could not clear the draft.'));
  }
  async function share() {
    if (!version || !projectId) throw new Error('Choose a published version.');
    const versionId = version.versionId;
    if (scope === 'room') {
      const result = await mutate<{roomId:string}>('create',{projectId,versionId});
      const id = roomCode(result.roomId);
      if (!id) throw new Error('Invite not confirmed.');
      record(id,'wavi://room/' + id);
    } else if (scope === 'review') {
      const result = await request<{trackingId:string;linkUrl:string}>('review',{projectId,versionId,allowDownload:download});
      record(result.trackingId,result.linkUrl);
    } else if (validPreview && approval && roomId) {
      const result = await mutate<{releaseId:string;url:string}>('release',{roomId,targetId:approval});
      record(result.releaseId,result.url); setApproval(''); setPreview(undefined);
    }
  }
  async function revoke(link:Link) {
    if (link.scope === 'room') await request('revoke',{roomId:link.id});
    if (link.scope === 'review') await request('revoke-review',{trackingId:link.id});
    if (link.scope === 'release') await request('revoke-release',{roomId:link.roomId,releaseId:link.id});
    if (link.id === roomId) onRoom('');
    setLinks(old => old.filter(l => l.id !== link.id)); setMessage('Revoked');
  }
  return <Dialog.Root open={open} onOpenChange={value => { if (!value && !busy) close(); }}>
    <Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-[90] bg-black/60"/>
      <Dialog.Content className="fixed left-1/2 top-1/2 z-[91] max-h-[85vh] w-[94vw] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border border-border bg-surface p-4 text-xs text-fg shadow-xl">
        <div className="flex items-center justify-between"><Dialog.Title className="truncate text-sm font-semibold">Share · {project.project_name}</Dialog.Title>
          <Dialog.Close asChild><Button aria-label="Close share sheet" size="icon" variant="ghost" disabled={busy}><X/></Button></Dialog.Close></div>
        <fieldset disabled={busy || !loaded} className="mt-2 space-y-3">
          <div className="grid grid-cols-3 gap-1 rounded-lg bg-background p-1">{(['room','review','release'] as const).map(s => <Button key={s} aria-pressed={scope === s} variant={scope === s ? 'secondary' : 'ghost'} onClick={() => {setScope(s);setMessage('');}}>{s[0].toUpperCase()+s.slice(1)}</Button>)}</div>
          <Dialog.Description className="leading-relaxed text-fg-secondary">{descriptions[scope]}</Dialog.Description>
          <select aria-label="Published mix" className={select} value={selected} onChange={e => setSelected(e.target.value)}>
            {!version && <option value={selected}>{versions.length ? 'Choose a version' : 'No published mix available'}</option>}
            {versions.map(v => <option key={v.versionId} value={v.versionId}>Published mix · v{v.versionNumber}</option>)}
          </select>
          <p className="text-warning">
            {checkpoint?.render === 'stale' && 'Local render out of date. '}
            Local renders do not update published mixes. Check the selected version before sharing.
          </p>
          {scope === 'review' && <label className="flex items-center gap-2"><input type="checkbox" checked={download} onChange={e => setDownload(e.target.checked)}/>Allow pinned pack downloads</label>}
          {scope === 'release' && online && (!host ? <p>Join the project’s Room as host to approve a mix.</p> : !validPreview ?
            <Button disabled={!version} onClick={() => run(async () => {
              const data = await request<AudioData>('preview',{roomId,versionId:selected});
              if (!data.assetId) throw new Error('Missing mix identity.');
              setPreview({url:audioUrl(data,data.sha256),assetId:data.assetId,sha256:data.sha256,versionId:selected,roomId:host.roomId});
            },true)}>Load release preview</Button> : <>
              <audio controls className="h-9 w-full" src={validPreview.url} onPlaying={() => setHeard(true)}/>
              {!approval && <Button disabled={!heard} onClick={() => run(async () => {
                const {versionId,assetId,sha256} = validPreview;
                const {event} = await mutate<{event:RoomEvent}>('approve',{roomId,versionId,assetId,sha256});
                if (!event?.id) throw new Error('Approval not confirmed.');
                setApproval(event.id);
              },true)}>Approve this mix only</Button>}
            </>)}
          {(!online || scope !== 'release' || (approval && validPreview)) && <Button variant="primary" className="w-full" disabled={online && !version} onClick={() => run(share,true)}>
            {!online ? 'Save private draft' : scope === 'room' ? 'Create Room invite' : scope === 'review' ? 'Create review link' : 'Confirm listener release'}</Button>}
          {links.filter(l => l.scope === scope).map(l => <div key={l.id} className="space-y-1 border-t border-border pt-2">
            <p>Last published · v{l.version}</p><div className="flex flex-wrap gap-1">
            <Button size="compact" onClick={() => run(async () => {await navigator.clipboard.writeText(l.url); setMessage('Copied');})}><Copy/>Copy link</Button>
            {scope === 'room' && <Button size="compact" disabled={!online || l.id === room?.roomId} onClick={() => onRoom(l.id)}>Open Room</Button>}
            {scope === 'release' && <Button size="compact" disabled={!online} onClick={() => run(async () => {
              const result = await request<{plays:number;firstPlayedAt:string|null}>('stats',{roomId:l.roomId,releaseId:l.id});
              setMessage(result.firstPlayedAt ? result.plays + ' plays · first ' + new Date(result.firstPlayedAt).toLocaleString() : 'No listener plays yet');
            })}>Listener activity</Button>}
            <Button variant="ghost" size="compact" disabled={!online} onClick={() => run(() => revoke(l))}>Revoke</Button></div>
          </div>)}
          {scope === 'room' && host && <details className="border-t border-border pt-2"><summary>Share aligned harmony</summary>
            <select className={select} aria-label="Aligned render" value={asset} onChange={e => setAsset(e.target.value)}>
              <option value="">Select one synced WAV</option>{candidates.map(f => <option key={f.id} value={f.cloud_asset_id!}>{f.file_name}</option>)}
            </select>
            <Button disabled={!online || !version || !candidates.some(f => f.cloud_asset_id === asset)} onClick={() => run(async () => {
              const {event} = await mutate<{event:RoomEvent}>('variation',{roomId,versionId:selected,assetId:asset,origin:'Aligned render',track:'Harmony'});
              if (!event?.id) throw new Error('Transfer not confirmed.');
              setMessage('Update shared · awaiting acceptance');
            })}>Share only this aligned WAV</Button>
          </details>}
        </fieldset>
        {(!online || message || busy) && <p role="status" className="mt-3 text-primary">{busy ? 'Working…' : message || 'Waiting for connection'}</p>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
