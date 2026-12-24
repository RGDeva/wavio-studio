import { expect, it } from 'vitest';
import { queueLabel } from './QueueStatus';

it('distinguishes queue state from uploader activity and connectivity', () => {
  const waiting = [{ status: 'pending' }];
  expect(queueLabel('idle', waiting, false)).toBe('Offline — queued');
  expect(queueLabel('paused:user', waiting, false)).toBe('Sync paused');
  expect(queueLabel('idle', waiting, true)).toBe('Queued');
  expect(queueLabel('idle', [{ status: 'retrying' }], true)).toBe('Queued');
  expect(queueLabel('idle', [{ status: 'failed' }], true)).toBe('Sync failed');
  expect(queueLabel('idle', [], true)).toBe('Idle');
  expect(queueLabel('idle', [], false)).toBe('Offline');
});
