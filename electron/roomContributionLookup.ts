import { createHash } from 'node:crypto';

export interface BoundRoom {
  roomId: string;
  cloudProjectId: string;
  versionId: string;
}

interface ContributionEvent {
  id: string;
  type: string;
  contributed?: boolean;
  versionId?: string;
  author: string;
  track: string;
  sha256?: string;
  fileName?: string;
}

interface RoomPage extends BoundRoom {
  projectId: string;
  versionNumber: number;
  isHost: boolean;
  nextAfter: number;
  events: ContributionEvent[];
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

export async function findRoomContribution(
  binding: BoundRoom, author: string, track: string, current: () => boolean,
  request: (body: Record<string, unknown>) => Promise<{ status: number; data?: unknown }>,
  save: (name: string, bytes: Uint8Array) => Promise<string>,
) {
  const unavailable = { status: 'unavailable', reason: 'The pinned Room contribution could not be verified.' } as const;
  const denied = { status: 'denied', reason: 'The pinned Room is no longer available.' } as const;
  const displayName = normalize(author);
  if (!displayName || !normalize(track)) return { status: 'not_found', reason: 'Specify the collaborator and track.' } as const;
  const found = new Map<string, ContributionEvent>();
  let after = 0;
  try {
    for (let pageNumber = 0; pageNumber < 20 && current(); pageNumber++) {
      const result = await request({ action: 'sync', roomId: binding.roomId, after });
      const room = result.data as RoomPage | undefined;
      if (result.status === 401 || result.status === 403 || !current()) return denied;
      if (result.status !== 200 || !room || room.roomId !== binding.roomId || room.isHost !== true ||
          room.projectId !== binding.cloudProjectId || room.versionId !== binding.versionId || !Array.isArray(room.events) ||
          !Number.isSafeInteger(room.nextAfter) || room.nextAfter < after) return unavailable;
      for (const event of room.events) {
        if (event?.type !== 'variation' || event.contributed !== true || event.versionId !== binding.versionId ||
            typeof event.id !== 'string' || !uuid.test(event.id) || typeof event.author !== 'string' ||
            typeof event.track !== 'string' || normalize(event.track) !== normalize(track)) continue;
        const candidate = normalize(event.author);
        if (candidate === displayName || candidate.startsWith(displayName + ' ')) found.set(event.id, event);
      }
      if (room.events.length === 100 && room.nextAfter > after) {
        after = room.nextAfter;
        continue;
      }
      if (room.events.length === 100) return unavailable;
      if (found.size !== 1) return found.size
        ? { status: 'ambiguous', reason: 'More than one contribution matches. Open the intended contribution in the Room.' } as const
        : { status: 'not_found', reason: 'No matching contribution in this pinned Room.' } as const;

      const [event] = found.values();
      const media = await request({ action: 'media', roomId: binding.roomId, targetId: event.id });
      const audio = media.data as { bytes?: ArrayBuffer; sha256?: string } | undefined;
      if (!current() || media.status === 401 || media.status === 403) return denied;
      if (media.status !== 200 || !event.sha256 || audio?.sha256 !== event.sha256 ||
          !(audio.bytes instanceof ArrayBuffer) || !audio.bytes.byteLength) return unavailable;
      const bytes = Buffer.from(audio.bytes);
      if (createHash('sha256').update(bytes).digest('hex') !== event.sha256) return unavailable;
      const safeName = (typeof event.fileName === 'string' ? event.fileName : event.track)
        .replace(/[.][Ww][Aa][Vv]$/, '').replace(/[^a-z0-9 _-]/gi, '_').slice(0, 100).trim();
      const filePath = await save((safeName || 'Contribution') + '.wav', bytes);
      if (!current()) return denied;
      return { summary: `Found ${event.fileName || event.track} from ${event.author} in pinned mix v${room.versionNumber}. WAV checksum verified.`,
        evidence: [binding.versionId, event.id, event.sha256], filePath, collaborator: event.author };
    }
    return current() ? unavailable : denied;
  } catch {
    return unavailable;
  }
}
