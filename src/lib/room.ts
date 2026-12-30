export interface RoomEvent {
  take?:import('./roomTake').Take;
  seq: number; id: string; type: string; author: string; createdAt: string;
  text?: string; timestampSeconds?: number; track?: string; stemId?: string; targetId?: string;
  versionNumber?: number; origin?: string; sampleRate?: number; durationSeconds?: number; sha256?: string;
  contributed?: boolean; fileName?: string; versionId?: string;
}
export interface Room {
  roomId: string; projectId: string; versionId: string; versionNumber: number; isHost: boolean;
  canAccept?: boolean; canResolve?: boolean; canContribute?: boolean;
  mix: {assetId: string; sha256: string}; participants: {name: string; isHost: boolean}[];
  events: RoomEvent[]; nextAfter: number;
}
export function roomActions(room: Pick<Room, 'canAccept' | 'canResolve'>, connected: boolean) {
  return {
    canAccept: connected && room.canAccept === true,
    canResolve: connected && room.canResolve === true,
  };
}

export function roomCode(value: string) {
  return /^(?:wavi:\/\/room\/)?([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\/?$/i.exec(value.trim())?.[1].toLowerCase();
}
export function applyPage(previous: Room | null, page: Room, roomId: string) {
  if (roomId !== page.roomId || !page.projectId || !page.versionId || !Array.isArray(page.participants) ||
      !Number.isSafeInteger(page.nextAfter) || page.nextAfter < (previous?.nextAfter ?? 0) ||
      (previous && (previous.projectId !== page.projectId || previous.versionId !== page.versionId))) {
    throw new Error('The shared revision changed. Rejoin the room.');
  }
  const events = new Map(previous?.events.map(e => [e.seq, e]));
  for (const event of page.events) {
    if (!Number.isSafeInteger(event.seq) || event.seq < 1 || event.seq > page.nextAfter || !event.id ||
        (events.has(event.seq) && events.get(event.seq)?.id !== event.id)) throw new Error('Invalid event sequence.');
    events.set(event.seq, event);
  }
  return { ...page, events: Array.from(events.values()).sort((a,b) => a.seq - b.seq) };
}
export function clock(seconds: number) {
  return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
}
export function readTime(value: string) {
  const match = /^(?:(\d+):)?(\d{1,2}(?:\.\d+)?)$/.exec(value.trim());
  return match && Number(match[2]) < 60 ? Number(match[1] ?? 0) * 60 + Number(match[2]) : NaN;
}
export function bar(seconds: number, bpm: number | null) {
  return bpm ? ' · Bar ' + (1 + Math.floor(seconds * bpm / 240)) : '';
}
export class RoomError extends Error {
  constructor(public status: number) {
    super(!status ? 'Waiting for connection' : [401,403,404,410].includes(status) ? 'Access unavailable. Check your invite.' :
      status === 409 ? 'Version conflict. Check the shared mix.' : 'Could not confirm this action.');
  }
}
