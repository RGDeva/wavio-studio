/**
 * Boundary validation for the Wavi workstation command protocol 1.0.
 *
 * The contract is explicit that TypeScript types alone cannot enforce it:
 * "Unknown versions, verbs, properties and invalid arguments fail closed."
 * A compile-time type checks nothing about a JSON object that arrived over the
 * network, so every inbound message is validated here before anything else
 * sees it.
 *
 * Validation is written by hand against the schema rather than pulled from a
 * validator library, for one reason: the contract's `additionalProperties:
 * false` and its conditional argument shapes are the parts most likely to be
 * got wrong, and they are the parts worth reading in full in the diff. The
 * schema file is vendored alongside as the authority, and
 * `contract.test.ts` cross-checks this code against it so the two cannot
 * drift silently.
 *
 * Pure: no I/O.
 */
import type {
  IssuedCommand, Operation, Verb, Provider, Target, ExpectedState,
} from './protocolTypes';

export const PROTOCOL_VERSION = '1.0' as const;

/** The closed verb vocabulary, exactly as the schema enumerates it. */
export const VERBS: readonly Verb[] = [
  'session.read',
  'session.state.read',
  'transport.play',
  'transport.stop',
  'transport.loop',
  'track.volume.set',
  'audio.revision.render',
] as const;

export const PROVIDERS: readonly Provider[] = [
  'ableton', 'fl-studio', 'amxos', 'deterministic-test',
] as const;

/**
 * Verbs the contract says always require local approval.
 *
 * `session.read` and `session.state.read` are "workstation policy" — the
 * workstation may still demand approval, and the contract is explicit that
 * cloud and device policy are independent: "Neither may waive the other's
 * requirements." So this is a floor, never a ceiling.
 */
export const APPROVAL_REQUIRED: ReadonlySet<Verb> = new Set<Verb>([
  'transport.play', 'transport.stop', 'transport.loop',
  'track.volume.set', 'audio.revision.render',
]);

export type Invalid = { ok: false; reason: string };
export type Valid<T> = { ok: true; value: T };
export type Checked<T> = Valid<T> | Invalid;

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
// RFC 3339 with a Z suffix, as the contract requires.
const UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** Reject any property the schema does not name. */
function noExtraKeys(o: Record<string, unknown>, allowed: readonly string[], where: string): string | null {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) return `${where} has an unsupported property "${k}"`;
  }
  return null;
}

function checkId(v: unknown, where: string): string | null {
  return typeof v === 'string' && ID_RE.test(v) ? null : `${where} must be an opaque id`;
}
function checkUtc(v: unknown, where: string): string | null {
  return typeof v === 'string' && UTC_RE.test(v) ? null : `${where} must be an RFC 3339 UTC instant ending in Z`;
}
function checkSha(v: unknown, where: string): string | null {
  // Full lowercase SHA-256, per the contract. A truncated or uppercase digest
  // is refused rather than normalised: a hash that does not match byte for
  // byte is not the hash that was agreed.
  return typeof v === 'string' && SHA256_RE.test(v) ? null : `${where} must be a full lowercase SHA-256`;
}

/** Validate an Operation, including its per-verb argument shape. */
export function validateOperation(input: unknown): Checked<Operation> {
  if (!isObject(input)) return { ok: false, reason: 'operation must be an object' };
  const extra = noExtraKeys(input, ['verb', 'arguments'], 'operation');
  if (extra) return { ok: false, reason: extra };

  const verb = input.verb;
  if (typeof verb !== 'string' || !(VERBS as readonly string[]).includes(verb)) {
    return { ok: false, reason: `unknown verb ${JSON.stringify(verb)}` };
  }
  const args = input.arguments;
  if (!isObject(args)) return { ok: false, reason: 'operation.arguments must be an object' };

  switch (verb as Verb) {
    case 'session.read':
    case 'session.state.read':
    case 'transport.play':
    case 'transport.stop': {
      const e = noExtraKeys(args, [], `${verb} arguments`);
      return e ? { ok: false, reason: e } : { ok: true, value: input as unknown as Operation };
    }

    case 'transport.loop': {
      const e = noExtraKeys(args, ['enabled'], 'transport.loop arguments');
      if (e) return { ok: false, reason: e };
      if (typeof args.enabled !== 'boolean') return { ok: false, reason: 'transport.loop needs a boolean "enabled"' };
      return { ok: true, value: input as unknown as Operation };
    }

    case 'track.volume.set': {
      const e = noExtraKeys(args, ['trackId', 'gainDb'], 'track.volume.set arguments');
      if (e) return { ok: false, reason: e };
      const idErr = checkId(args.trackId, 'track.volume.set trackId');
      if (idErr) return { ok: false, reason: idErr };
      // Absolute gain in dB, not a normalised fader position. A relative or
      // 0..1 value silently means something different on every DAW.
      if (typeof args.gainDb !== 'number' || !Number.isFinite(args.gainDb)) {
        return { ok: false, reason: 'track.volume.set needs a finite numeric "gainDb"' };
      }
      return { ok: true, value: input as unknown as Operation };
    }

    case 'audio.revision.render': {
      const e = noExtraKeys(args, ['operation', 'semitones'], 'audio.revision.render arguments');
      if (e) return { ok: false, reason: e };
      if (args.operation !== 'transpose') {
        return { ok: false, reason: 'audio.revision.render only supports operation "transpose" in v1' };
      }
      const s = args.semitones;
      if (typeof s !== 'number' || !Number.isInteger(s) || s === 0 || s < -12 || s > 12) {
        return { ok: false, reason: 'semitones must be a nonzero integer between -12 and 12' };
      }
      return { ok: true, value: input as unknown as Operation };
    }
  }
}

function validateTarget(input: unknown, verb: Verb): Checked<Target> {
  if (!isObject(input)) return { ok: false, reason: 'target must be an object' };
  const e = noExtraKeys(input, ['projectId', 'sessionId', 'workstationId', 'assetId'], 'target');
  if (e) return { ok: false, reason: e };
  for (const k of ['projectId', 'sessionId', 'workstationId'] as const) {
    const err = checkId(input[k], `target.${k}`);
    if (err) return { ok: false, reason: err };
  }
  if (input.assetId !== undefined) {
    const err = checkId(input.assetId, 'target.assetId');
    if (err) return { ok: false, reason: err };
  }
  // The schema makes assetId conditionally required: "A render requires
  // target.assetId and expected.source."
  if (verb === 'audio.revision.render' && input.assetId === undefined) {
    return { ok: false, reason: 'audio.revision.render requires target.assetId' };
  }
  return { ok: true, value: input as unknown as Target };
}

function validateExpected(input: unknown, verb: Verb): Checked<ExpectedState> {
  if (!isObject(input)) return { ok: false, reason: 'expected must be an object' };
  const e = noExtraKeys(input, ['projectStateRevision', 'source'], 'expected');
  if (e) return { ok: false, reason: e };
  const revErr = checkId(input.projectStateRevision, 'expected.projectStateRevision');
  if (revErr) return { ok: false, reason: revErr };

  if (input.source !== undefined) {
    if (!isObject(input.source)) return { ok: false, reason: 'expected.source must be an object' };
    const se = noExtraKeys(input.source, ['assetVersionId', 'sha256'], 'expected.source');
    if (se) return { ok: false, reason: se };
    const vErr = checkId(input.source.assetVersionId, 'expected.source.assetVersionId');
    if (vErr) return { ok: false, reason: vErr };
    const hErr = checkSha(input.source.sha256, 'expected.source.sha256');
    if (hErr) return { ok: false, reason: hErr };
  }
  if (verb === 'audio.revision.render' && input.source === undefined) {
    return { ok: false, reason: 'audio.revision.render requires expected.source' };
  }
  return { ok: true, value: input as unknown as ExpectedState };
}

/**
 * Validate an IssuedCommand off the wire.
 *
 * An unknown `protocolVersion` is refused rather than best-effort parsed: the
 * contract says an incompatible change requires a new version, so a message
 * claiming one we do not implement is a message we cannot reason about.
 */
export function validateIssuedCommand(input: unknown): Checked<IssuedCommand> {
  if (!isObject(input)) return { ok: false, reason: 'command must be an object' };
  const extra = noExtraKeys(input, [
    'protocolVersion', 'commandId', 'target', 'expected', 'operation',
    'requesterUserId', 'issuedAt', 'expiresAt',
  ], 'command');
  if (extra) return { ok: false, reason: extra };

  if (input.protocolVersion !== PROTOCOL_VERSION) {
    return { ok: false, reason: `unsupported protocolVersion ${JSON.stringify(input.protocolVersion)}` };
  }
  for (const [k, label] of [['commandId', 'commandId'], ['requesterUserId', 'requesterUserId']] as const) {
    const err = checkId(input[k], label);
    if (err) return { ok: false, reason: err };
  }
  for (const k of ['issuedAt', 'expiresAt'] as const) {
    const err = checkUtc(input[k], k);
    if (err) return { ok: false, reason: err };
  }

  const op = validateOperation(input.operation);
  if (!op.ok) return op;
  const verb = (op.value as { verb: Verb }).verb;

  const target = validateTarget(input.target, verb);
  if (!target.ok) return target;
  const expected = validateExpected(input.expected, verb);
  if (!expected.ok) return expected;

  if (Date.parse(input.expiresAt as string) <= Date.parse(input.issuedAt as string)) {
    return { ok: false, reason: 'expiresAt must be after issuedAt' };
  }
  // "A v1 command expires at most 15 minutes after issuance."
  const FIFTEEN_MIN = 15 * 60 * 1000;
  if (Date.parse(input.expiresAt as string) - Date.parse(input.issuedAt as string) > FIFTEEN_MIN) {
    return { ok: false, reason: 'a v1 command may not expire more than 15 minutes after issuance' };
  }

  return { ok: true, value: input as unknown as IssuedCommand };
}

/** Has this command passed its expiry at the given moment? */
export function isExpired(command: IssuedCommand, now: Date): boolean {
  return Date.parse(command.expiresAt) <= now.getTime();
}

/** Does the contract's floor require local approval for this verb? */
export function requiresLocalApproval(verb: Verb): boolean {
  return APPROVAL_REQUIRED.has(verb);
}
