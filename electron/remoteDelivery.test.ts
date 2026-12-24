import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { freshRemoteCommand, RemoteDelivery } from './remoteDelivery';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('starts only on explicit consent and stops across account generations', async () => {
  let generation: number | null = null;
  const poll = vi.fn(async () => ({ paired: true }));
  const delivery = new RemoteDelivery(() => generation, poll);
  expect(delivery.setEnabled(true)).toBe(false);
  generation = 0;
  await vi.advanceTimersByTimeAsync(10000);
  expect(poll).not.toHaveBeenCalled();
  expect(delivery.setEnabled(true)).toBe(true);
  await vi.advanceTimersByTimeAsync(750);
  expect(poll).toHaveBeenCalledTimes(2);
  generation++;
  await vi.advanceTimersByTimeAsync(5000);
  expect(delivery.enabled()).toBe(false);
  expect(poll).toHaveBeenCalledTimes(2);
});

it('does not overlap polls and invalidates in-flight work on opt-out', async () => {
  let finish!: () => void;
  const poll = vi.fn(async (current: () => boolean) => {
    await new Promise<void>(resolve => { finish = resolve; });
    return { paired: current() };
  });
  const delivery = new RemoteDelivery(() => 1, poll);
  delivery.setEnabled(true);
  await vi.advanceTimersByTimeAsync(10000);
  expect(poll).toHaveBeenCalledTimes(1);
  delivery.setEnabled(false);
  expect(poll.mock.calls[0][0]()).toBe(false);
  finish();
  await vi.advanceTimersByTimeAsync(10000);
  expect(poll).toHaveBeenCalledTimes(1);
});

it('backs off when offline or unpaired and resumes on success', async () => {
  const poll = vi.fn(async () => ({ paired: true }))
    .mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ paired: false });
  const delivery = new RemoteDelivery(() => 1, poll);
  delivery.setEnabled(true);
  await vi.advanceTimersByTimeAsync(7999);
  expect(poll).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(751);
  expect(poll).toHaveBeenCalledTimes(5);
  delivery.setEnabled(false);
});

it('fails closed for missing, future or expired dispatch times', () => {
  const now = Date.now();
  expect(freshRemoteCommand('invalid', now)).toBe(false);
  for (const age of [-1, 0, 119999, 120000]) {
    expect(freshRemoteCommand(new Date(now - age).toISOString(), now)).toBe(age >= 0 && age < 120000);
  }
});
