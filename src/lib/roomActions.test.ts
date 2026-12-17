import { describe, expect, it } from 'vitest';
import { roomActions } from './room';

describe('Room moderation controls', () => {
  const hidden = { canAccept: false, canResolve: false };
  const allowed = { canAccept: true, canResolve: true };

  it('hides both for Viewers, older servers and malformed grants', () => {
    expect(roomActions(hidden, true)).toEqual(hidden);
    expect(roomActions({}, true)).toEqual(hidden);
    expect(roomActions(JSON.parse('{"canAccept":"true","canResolve":1}'), true)).toEqual(hidden);
  });

  it('honors only the current sync and each grant independently', () => {
    expect(roomActions(allowed, true)).toEqual(allowed);
    expect(roomActions(allowed, false)).toEqual(hidden);
    expect(roomActions({ canResolve: true }, true)).toEqual({ ...hidden, canResolve: true });
    expect(roomActions({ canAccept: true }, true)).toEqual({ ...hidden, canAccept: true });
  });
});
