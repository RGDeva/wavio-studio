import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFlRoomSeek } from './flRoomSeek';

const projectTitle = 'WAVI-0123456789abcdef01234567';
const project = { cloudProjectId: 'cloud', versionId: 'v1', seconds: 2.25 };
const mapping = {
  ...project, projectTitle, mixStartSeconds: 0.25, constantBpm: 120, ppq: 96,
  flpSha256: createHash('sha256').update('pinned-flp').digest('hex'),
};
const pause = async () => {};
let dir: string;
let filePath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wavi-fl-room-'));
  filePath = join(dir, 'Pinned.flp');
  await writeFile(filePath, 'pinned-flp');
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('pinned FL Room seek', () => {
  it('maps server note time and mix origin to ticks, then independently verifies advancing playback', async () => {
    const request = vi.fn().mockResolvedValueOnce('ready').mockResolvedValueOnce('set:480').mockResolvedValueOnce('1:504');
    const now = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(150);
    const seek = createFlRoomSeek({ loadMapping: async () => mapping, request, pause, now });
    await expect(seek({ ...project, filePath }, () => true)).resolves.toBe(true);
    const [arm, go, state] = request.mock.calls.map(([payload]) => payload as string);
    expect(arm).toMatch(/^arm:[a-f0-9]{16}:WAVI-0123456789abcdef01234567:120:96:480$/);
    expect(go).toBe(arm.replace(/^arm:/, 'go:'));
    expect(state).toBe(arm.replace(/^arm:/, 'state:'));
  });

  it.each([null, { ...mapping, versionId: 'v2' }, { ...mapping, mixStartSeconds: -1 },
    { ...mapping, ppq: 0 }, { ...mapping, constantBpm: NaN }, { ...mapping, flpSha256: '0'.repeat(64) }])
  ('keeps unknown, unbound or changed projects off MIDI (%j)', async config => {
    const request = vi.fn();
    const seek = createFlRoomSeek({ loadMapping: async () => config, request, pause });
    await expect(seek({ ...project, filePath }, () => true)).resolves.toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([null, 'rejected'])('sends only the probe when FL cannot confirm the project (%j)', async reply => {
    const request = vi.fn().mockResolvedValue(reply);
    const seek = createFlRoomSeek({ loadMapping: async () => mapping, request, pause });
    await expect(seek({ ...project, filePath }, () => true)).resolves.toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([['set:479', '1:504', 150], ['set:480', null, 150], ['set:480', '0:500', 150],
    ['set:480', '1:480', 150], ['set:480', '1:900', 150], ['set:480', '1:504', 2001]])
  ('withholds a receipt after an unverified seek or playback (%j %j %j)', async (go, state, end) => {
    const request = vi.fn().mockResolvedValueOnce('ready').mockResolvedValueOnce(go).mockResolvedValueOnce(state);
    const now = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(end);
    const seek = createFlRoomSeek({ loadMapping: async () => mapping, request, now, pause });
    await expect(seek({ ...project, filePath }, () => true)).resolves.toBe(false);
  });

  it('stops before seeking if authorization expires while probing', async () => {
    let authorized = true;
    const request = vi.fn(async () => { authorized = false; return 'ready'; });
    const seek = createFlRoomSeek({ loadMapping: async () => mapping, request, pause });
    await expect(seek({ ...project, filePath }, () => authorized)).resolves.toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
