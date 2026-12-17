import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { findRoomContribution } from './roomContributionLookup';
import { createStudioActionExecutor, typedStudioAction } from './studioActions';

const binding = { roomId: 'room', cloudProjectId: 'cloud', versionId: 'v1' };
const bytes = Uint8Array.from([82, 73, 70, 70]);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const event = { id: '7295856e-3cee-4ad3-ac14-3f76a7dc6067', type: 'variation', contributed: true,
  versionId: 'v1', author: 'Maya Chen', track: 'Harmony', sha256, fileName: 'Harmony.wav' };
const room = { roomId: 'room', projectId: 'cloud', versionId: 'v1', versionNumber: 1, isHost: true,
  nextAfter: 1, events: [event] };

describe('typed pinned Room commands', () => {
  it('routes the note request with the bound Room version', async () => {
    const navigateToComment = vi.fn().mockResolvedValue({ status: 'seek_verified', target: 'fl_studio' });
    const execute = createStudioActionExecutor({
      navigateToComment, pinnedReviewVersion: id => id === 'local' ? 'v1' : undefined,
      playLatestMix: vi.fn(), runSavedSkill: vi.fn(),
    });
    await expect(execute(typedStudioAction('Take me to Maya’s note', 'local'))).resolves.toMatchObject({ status: 'seek_verified' });
    expect(navigateToComment).toHaveBeenCalledWith(expect.objectContaining({
      tool: 'navigate_to_comment', arguments: { projectId: 'local', query: 'Take me to Maya’s note', versionId: 'v1' },
    }));
  });

  it('routes the harmony command to the typed executor instead of the generic stem matcher', async () => {
    const agentCommand = vi.fn().mockResolvedValue({ status: 'verified' });
    const execute = createStudioActionExecutor({
      navigateToComment: vi.fn(), playLatestMix: vi.fn(), runSavedSkill: vi.fn(), agentCommand,
    });
    await execute(typedStudioAction('Find the harmony Maya sent', 'local'));
    expect(agentCommand).toHaveBeenCalledWith('find_room_contribution', { projectId: 'local', author: 'Maya', track: 'harmony' });
  });

  it('retrieves and materializes the validated author’s exact contribution', async () => {
    const request = vi.fn().mockResolvedValueOnce({ status: 200, data: room })
      .mockResolvedValueOnce({ status: 200, data: { bytes: bytes.buffer, sha256 } });
    const save = vi.fn().mockResolvedValue('/test/Harmony.wav');
    const result = await findRoomContribution(binding, 'Maya', 'harmony', () => true, request, save);
    expect(request).toHaveBeenLastCalledWith({ action: 'media', roomId: 'room', targetId: event.id });
    expect(result).toMatchObject({ filePath: '/test/Harmony.wav', evidence: ['v1', event.id, sha256] });
    expect(save).toHaveBeenCalledWith('Harmony.wav', Buffer.from(bytes));
  });

  it.each([
    [{ ...room, versionId: 'v2' }, 'unavailable'],
    [{ ...room, events: [event, { ...event, id: 'b2899467-e370-46de-b78e-1e25d4216707' }] }, 'ambiguous'],
  ] as const)('declines an unpinned or ambiguous result', async (page, status) => {
    const request = vi.fn().mockResolvedValue({ status: 200, data: page });
    const save = vi.fn();
    expect(await findRoomContribution(binding, 'Maya', 'harmony', () => true, request, save)).toMatchObject({ status });
    expect(request).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
  });

  it('declines media whose actual bytes do not match the Room checksum', async () => {
    const request = vi.fn().mockResolvedValueOnce({ status: 200, data: room })
      .mockResolvedValueOnce({ status: 200, data: { bytes: new ArrayBuffer(4), sha256 } });
    const save = vi.fn();
    expect(await findRoomContribution(binding, 'Maya', 'Harmony', () => true, request, save)).toMatchObject({ status: 'unavailable' });
    expect(save).not.toHaveBeenCalled();
  });
});
