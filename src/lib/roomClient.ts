import { api } from './api';
import { RoomError } from './room';

export async function request<T>(action: string, values: Record<string, unknown>): Promise<T> {
  if (!api.room) throw new Error('Update Studio to use Room.');
  const { status, data } = await api.room.request({ action, ...values });
  if (status < 200 || status >= 300 || !data) throw new RoomError(status);
  return data as T;
}

export interface AudioData { bytes: ArrayBuffer; sha256: string; assetId: string }
export function audioUrl(data: AudioData, expected: string) {
  if (!expected || data.sha256 !== expected || !data.bytes.byteLength) throw new Error('Audio verification failed.');
  return URL.createObjectURL(new Blob([data.bytes], { type: 'audio/wav' }));
}
