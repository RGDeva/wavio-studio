import { describe, expect, it, vi } from 'vitest';
import { createDawController } from './dawController';

const command = { op: 'set', track: 0, field: 'mute', value: true } as const;
const change = { field: 'mute', before: false, after: true, track: 0, name: 'A', position: 0, undo: false };
const preview = { status: 'preview', id: 'one', change };
const context = {
  host: 'ableton' as const, filePath: '/tmp/test.als', allowed: () => true, approve: async () => true,
};

describe('DAW control', () => {
  it('reports only read-only FL and no Logic or Pro Tools support', () => {
    for (const host of ['logic', 'pro-tools', 'fl-studio'] as const) {
      expect(createDawController({ ...context, host }).capabilities).toEqual(host === 'fl-studio' ? ['state'] : []);
    }
  });

  it('validates before contacting the DAW', async () => {
    const request = vi.fn();
    await createDawController(context, request).run({ ...command, track: -1 });
    await createDawController({ ...context, allowed: () => false }, request).run(command);
    expect(request).not.toHaveBeenCalled();
  });

  it('does not execute after rejection or selection change', async () => {
    for (const accepted of [true, false]) {
      let current = true;
      const request = vi.fn().mockResolvedValue(preview);
      const controller = createDawController({
        ...context, allowed: () => current, approve: async () => {
          current = !accepted;
          return accepted;
        },
      }, request);
      expect((await controller.run(command)).status).toBe('failed');
      expect(request).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects an unbound or mismatched undo before approval', async () => {
    const approve = vi.fn();
    const request = vi.fn().mockResolvedValue({
      ...preview, change: { ...change, undo: true }, undoOf: 'a'.repeat(48),
    });
    const controller = createDawController({ ...context, approve }, request);
    for (const editId of ['', 'b'.repeat(48)]) {
      expect((await controller.run({ op: 'undo', editId })).status).toBe('failed');
    }
    expect(request).toHaveBeenCalledTimes(1);
    expect(approve).not.toHaveBeenCalled();
  });

  it('requires observed values and never retries a lost write', async () => {
    for (const actual of [true, false, null]) {
      const request = vi.fn().mockResolvedValueOnce(preview)
        .mockResolvedValueOnce(actual === null ? null : { status: 'confirmed', actual });
      const result = await createDawController(context, request).run(command);
      expect(result.status).toBe(actual ? 'confirmed' : 'unconfirmed');
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls[1][0]).toEqual({
        command: 'control', set_path: context.filePath, phase: 'execute', id: 'one',
      });
    }
  });
});
