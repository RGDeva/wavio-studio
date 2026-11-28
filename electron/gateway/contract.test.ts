/**
 * Boundary validation against protocol 1.0.
 *
 * The contract says unknown versions, verbs, properties and invalid arguments
 * must fail closed. These assert that, and — more importantly — cross-check
 * this hand-written validator against the vendored JSON Schema so the two
 * cannot drift. A validator that agrees only with itself is decoration.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  VERBS, PROVIDERS, PROTOCOL_VERSION, validateOperation, validateIssuedCommand,
  isExpired, requiresLocalApproval, APPROVAL_REQUIRED,
} from './contract';

const SCHEMA = JSON.parse(readFileSync(
  join(__dirname, '..', '..', 'docs', 'contracts', 'workstation-command.v1.schema.json'), 'utf8'));

const base = {
  protocolVersion: '1.0',
  commandId: 'cmd_123',
  requesterUserId: 'usr_1',
  target: { projectId: 'p1', sessionId: 's1', workstationId: 'w1' },
  expected: { projectStateRevision: 'rev1' },
  operation: { verb: 'transport.play', arguments: {} },
  issuedAt: '2026-11-28T10:00:00Z',
  expiresAt: '2026-11-28T10:10:00Z',
};

describe('this validator matches the published schema', () => {
  it('implements exactly the schema’s verb enum', () => {
    expect([...VERBS].sort()).toEqual([...SCHEMA.definitions.Verb.enum].sort());
  });

  it('implements exactly the schema’s provider enum', () => {
    expect([...PROVIDERS].sort()).toEqual([...SCHEMA.definitions.Provider.enum].sort());
  });

  it('pins the protocol version the schema declares', () => {
    expect(PROTOCOL_VERSION).toBe(SCHEMA.definitions.IssuedCommand.properties.protocolVersion.const);
  });

  it('requires every field the schema requires on IssuedCommand', () => {
    for (const field of SCHEMA.definitions.IssuedCommand.required) {
      const broken: any = { ...base };
      delete broken[field];
      expect(validateIssuedCommand(broken).ok, `missing ${field} must fail`).toBe(false);
    }
  });
});

describe('unknown things fail closed', () => {
  it('rejects an unknown protocol version', () => {
    const r = validateIssuedCommand({ ...base, protocolVersion: '1.1' });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/unsupported protocolVersion/);
  });

  it('rejects an unknown verb', () => {
    expect(validateOperation({ verb: 'shell.exec', arguments: {} }).ok).toBe(false);
    expect(validateOperation({ verb: 'run_command', arguments: { command: 'ls' } }).ok).toBe(false);
  });

  it('rejects an unknown property anywhere', () => {
    expect(validateIssuedCommand({ ...base, extra: 1 }).ok).toBe(false);
    expect(validateIssuedCommand({ ...base, target: { ...base.target, rogue: 1 } }).ok).toBe(false);
    expect(validateIssuedCommand({ ...base, expected: { ...base.expected, rogue: 1 } }).ok).toBe(false);
    expect(validateOperation({ verb: 'transport.play', arguments: { sneaky: 1 } }).ok).toBe(false);
  });

  it('rejects arguments on verbs that take none', () => {
    for (const verb of ['session.read', 'session.state.read', 'transport.play', 'transport.stop']) {
      expect(validateOperation({ verb, arguments: {} }).ok, verb).toBe(true);
      expect(validateOperation({ verb, arguments: { x: 1 } }).ok, verb).toBe(false);
    }
  });
});

describe('per-verb argument shapes', () => {
  it('transport.loop needs a real boolean', () => {
    expect(validateOperation({ verb: 'transport.loop', arguments: { enabled: true } }).ok).toBe(true);
    for (const bad of ['true', 1, null, undefined]) {
      expect(validateOperation({ verb: 'transport.loop', arguments: { enabled: bad } }).ok, String(bad)).toBe(false);
    }
  });

  it('track.volume.set needs a trackId and an absolute gainDb', () => {
    expect(validateOperation({ verb: 'track.volume.set', arguments: { trackId: 't1', gainDb: -6 } }).ok).toBe(true);
    // A normalised 0..1 fader position is NOT what this verb means; it is
    // only rejected when non-numeric, so the adapter must treat it as dB.
    expect(validateOperation({ verb: 'track.volume.set', arguments: { trackId: 't1' } }).ok).toBe(false);
    expect(validateOperation({ verb: 'track.volume.set', arguments: { gainDb: -6 } }).ok).toBe(false);
    expect(validateOperation({ verb: 'track.volume.set', arguments: { trackId: 't1', gainDb: NaN } }).ok).toBe(false);
    expect(validateOperation({ verb: 'track.volume.set', arguments: { trackId: 't1', gainDb: -6, volume: 0.5 } }).ok).toBe(false);
  });

  it('audio.revision.render enforces the transpose range', () => {
    const ok = (semitones: number) =>
      validateOperation({ verb: 'audio.revision.render', arguments: { operation: 'transpose', semitones } }).ok;
    expect(ok(1)).toBe(true);
    expect(ok(-12)).toBe(true);
    expect(ok(12)).toBe(true);
    expect(ok(0)).toBe(false);      // nonzero
    expect(ok(13)).toBe(false);
    expect(ok(-13)).toBe(false);
    expect(ok(1.5)).toBe(false);    // integer
    expect(validateOperation({ verb: 'audio.revision.render', arguments: { operation: 'reverse', semitones: 1 } }).ok).toBe(false);
  });
});

describe('conditional requirements the schema imposes', () => {
  const render = { verb: 'audio.revision.render', arguments: { operation: 'transpose', semitones: 2 } };

  it('a render requires target.assetId and expected.source', () => {
    expect(validateIssuedCommand({ ...base, operation: render }).ok).toBe(false);
    expect(validateIssuedCommand({
      ...base, operation: render,
      target: { ...base.target, assetId: 'a1' },
    }).ok).toBe(false);
    expect(validateIssuedCommand({
      ...base, operation: render,
      target: { ...base.target, assetId: 'a1' },
      expected: { projectStateRevision: 'rev1', source: { assetVersionId: 'v1', sha256: 'a'.repeat(64) } },
    }).ok).toBe(true);
  });

  it('a source hash must be a full lowercase SHA-256', () => {
    const withSource = (sha: string) => validateIssuedCommand({
      ...base, operation: render,
      target: { ...base.target, assetId: 'a1' },
      expected: { projectStateRevision: 'rev1', source: { assetVersionId: 'v1', sha256: sha } },
    }).ok;
    expect(withSource('a'.repeat(64))).toBe(true);
    expect(withSource('A'.repeat(64))).toBe(false);   // uppercase
    expect(withSource('a'.repeat(63))).toBe(false);   // truncated
  });
});

describe('timestamps and expiry', () => {
  it('requires RFC 3339 with a Z suffix', () => {
    expect(validateIssuedCommand({ ...base, issuedAt: '2026-11-28T10:00:00+00:00' }).ok).toBe(false);
    expect(validateIssuedCommand({ ...base, issuedAt: '2026-11-28 10:00:00Z' }).ok).toBe(false);
  });

  it('refuses an expiry beyond the 15-minute v1 ceiling', () => {
    expect(validateIssuedCommand({ ...base, expiresAt: '2026-11-28T10:15:00Z' }).ok).toBe(true);
    expect(validateIssuedCommand({ ...base, expiresAt: '2026-11-28T10:15:01Z' }).ok).toBe(false);
    expect(validateIssuedCommand({ ...base, expiresAt: '2026-11-28T09:59:00Z' }).ok).toBe(false);
  });

  it('knows when a command has expired', () => {
    const cmd = validateIssuedCommand(base);
    expect(cmd.ok).toBe(true);
    if (!cmd.ok) return;
    expect(isExpired(cmd.value, new Date('2026-11-28T10:09:59Z'))).toBe(false);
    expect(isExpired(cmd.value, new Date('2026-11-28T10:10:00Z'))).toBe(true);
  });
});

describe('approval floor', () => {
  it('every mutating verb requires local approval', () => {
    for (const v of ['transport.play', 'transport.stop', 'transport.loop', 'track.volume.set', 'audio.revision.render'] as const) {
      expect(requiresLocalApproval(v), v).toBe(true);
    }
  });

  it('reads are workstation policy — a floor, not a ceiling', () => {
    // The contract: cloud and device policy are independent and "neither may
    // waive the other's requirements". So the workstation may still demand
    // approval for a read; this set only says what it may never skip.
    expect(requiresLocalApproval('session.read')).toBe(false);
    expect(APPROVAL_REQUIRED.has('session.read')).toBe(false);
  });
});
