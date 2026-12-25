import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AT_SKEW_MS, HINT_FILE_MAX, HINT_FILE_MAX_BYTES, HINT_FILE_NAME, createHintDismissalFile } from './hintDismissalFile';
import { COMPANION_DISMISSALS_MAX, createDismissalLimit } from './dismissHint';

const A = `acct_${'a'.repeat(20)}`;
const B = `acct_${'b'.repeat(20)}`;
const T = 1_700_000_000_000;
const k = (n: number) => n.toString(16).padStart(16, '0');
let dir: string;
let now: number;
let lines: string[];
const open = () => createHintDismissalFile({ dir, now: () => now, log: line => lines.push(line) });
const onDisk = () => JSON.parse(fs.readFileSync(path.join(dir, HINT_FILE_NAME), 'utf8'));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wavi-hints-'));
  now = T;
  lines = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('the saved hint dismissals file', () => {
  it('round-trips the window\'s hints and events for one account, with a salt that stays the same', () => {
    const first = open();
    const loaded = first.load(A);
    expect(loaded).toMatchObject({ account: A, hints: [], events: [] });
    const salt = (loaded as { salt: string }).salt;
    expect(salt).toMatch(/^[0-9a-f]{32}$/);
    const hints = [{ k: k(1), by: 'desktop', at: T - 5, exp: T + 60_000 }, { k: k(2), by: 'companion', at: T - 1, exp: T + 600_000 }];
    const events = [{ f: k(3), at: T - 1, exp: T + 600_000 }];
    expect(first.save(A, A, { hints, events })).toBe(true);
    // A restart: a new reader of the same folder.
    expect(open().load(A)).toEqual({ account: A, salt, hints, events });
    expect((fs.statSync(path.join(dir, HINT_FILE_NAME)).mode & 0o777).toString(8)).toBe('600');
    // Written through a temporary file that is renamed: none is left behind.
    expect(fs.readdirSync(dir)).toEqual([HINT_FILE_NAME]);
  });

  it('prunes expired entries on load and on write', () => {
    const file = open();
    file.load(A);
    file.save(A, A, { hints: [{ k: k(1), by: 'desktop', at: T, exp: T + 1000 }, { k: k(2), by: 'companion', at: T, exp: T - 1 }],
      events: [{ f: k(3), at: T, exp: T + 1000 }, { f: k(4), at: T, exp: T }] });
    expect(onDisk().hints.map((row: { k: string }) => row.k)).toEqual([k(1)]);
    expect(onDisk().events.map((row: { f: string }) => row.f)).toEqual([k(3)]);
    now = T + 2000;
    expect(open().load(A)).toMatchObject({ hints: [], events: [] });
    expect(onDisk().hints).toEqual([]);
  });

  it('keeps at most HINT_FILE_MAX hints and events, dropping the oldest, and nothing kept longer than a week', () => {
    const file = open();
    file.load(A);
    const hints = Array.from({ length: HINT_FILE_MAX + 20 }, (_, i) => ({ k: k(i), by: 'desktop', at: T + i, exp: T + 60_000 }));
    const events = Array.from({ length: HINT_FILE_MAX + 20 }, (_, i) => ({ f: k(i), at: T + i, exp: T + 60_000 }));
    file.save(A, A, { hints: [...hints, { k: k(99_999), by: 'desktop', at: T, exp: T + 30 * 24 * 3600_000 }], events });
    const saved = onDisk();
    expect(saved.hints).toHaveLength(HINT_FILE_MAX);
    expect(saved.hints[0].k).toBe(k(20));
    expect(saved.hints.some((row: { k: string }) => row.k === k(99_999))).toBe(false);
    expect(saved.events).toHaveLength(HINT_FILE_MAX);
    expect(saved.events[0].f).toBe(k(20));
  });

  it('stores only hashes, origins and times: paths, names, text and unknown fields are dropped', () => {
    const file = open();
    file.load(A);
    file.save(A, A, {
      hints: [
        { k: '/Users/sam/Music/Glass Harbor/Bounces/Mix v5.wav', by: 'desktop', at: T, exp: T + 1000 },
        { k: k(1), by: 'phone', at: T, exp: T + 1000 },
        { k: k(2), by: 'desktop', at: 'soon', exp: T + 1000 },
        { k: k(3), by: 'companion', at: T, exp: T + 1000, text: 'Glass Harbor Mix v5.wav after Maya’s note', projectName: 'Glass Harbor' },
      ],
      events: [{ f: 'bounce:/Users/sam/x.wav', at: T, exp: T + 1000 }, { f: k(4), at: T, exp: T + 1000, payload: '{"filePath":"/Users/sam/x.wav"}' }],
      token: 'wv_secret',
    });
    const text = fs.readFileSync(path.join(dir, HINT_FILE_NAME), 'utf8');
    expect(onDisk().hints).toEqual([{ k: k(3), by: 'companion', at: T, exp: T + 1000 }]);
    expect(onDisk().events).toEqual([{ f: k(4), at: T, exp: T + 1000 }]);
    expect(text).not.toMatch(/Users|Glass|Maya|wv_secret|\.wav|filePath/);
    expect(Object.keys(onDisk()).sort()).toEqual(['account', 'caps', 'events', 'hints', 'salt', 'v']);
  });

  it('ignores a corrupt or unreadable file without throwing, and logs no content', () => {
    fs.writeFileSync(path.join(dir, HINT_FILE_NAME), '{"v":1,"account":"acct_secret /Users/sam/Music", "hints": [');
    expect(open().load(A)).toMatchObject({ account: A, hints: [], events: [] });
    expect(lines).toEqual(['[hint-dismissals] the file is not readable as saved dismissals; ignoring it']);
    for (const garbage of ['null', '[]', '"x"', '{"v":2}', `{"v":1,"account":"${A}","salt":"nothex"}`]) {
      fs.writeFileSync(path.join(dir, HINT_FILE_NAME), garbage);
      expect(open().load(A)).toMatchObject({ account: A, hints: [] });
    }
    // A folder where the file should be: unreadable, and unwritable, still never throws.
    fs.rmSync(path.join(dir, HINT_FILE_NAME));
    fs.mkdirSync(path.join(dir, HINT_FILE_NAME));
    const file = open();
    expect(file.load(A)).toMatchObject({ account: A, hints: [] });
    expect(file.save(A, A, { hints: [{ k: k(1), by: 'desktop', at: T, exp: T + 1 }], events: [] })).toBe(true);
    expect(lines.join('\n')).not.toMatch(/Users|secret/);
    expect(fs.readdirSync(dir)).toEqual([HINT_FILE_NAME]);
  });

  it('never lets one account read another\'s, refuses saves for another account, and clears on sign-out', () => {
    const file = open();
    const saltA = (file.load(A) as { salt: string }).salt;
    file.save(A, A, { hints: [{ k: k(1), by: 'desktop', at: T, exp: T + 60_000 }], events: [] });
    // A save racing an account switch (the window loaded for A, main now has B) writes nothing.
    expect(file.save(B, A, { hints: [], events: [] })).toBe(false);
    expect(file.save(null, A, { hints: [], events: [] })).toBe(false);
    expect(file.save(A, A, 'nope')).toBe(false);
    expect(onDisk().hints).toHaveLength(1);
    // Signed out: nothing to load.
    expect(open().load(null)).toEqual({ account: null });
    // Another account starting Studio with A's file left behind reads nothing, with a new salt.
    const other = open().load(B) as { salt: string; hints: unknown[] };
    expect(other.hints).toEqual([]);
    expect(other.salt).not.toBe(saltA);
    expect(onDisk().account).toBe(B);
    file.clear();
    expect(fs.existsSync(path.join(dir, HINT_FILE_NAME))).toBe(false);
    expect(open().load(A)).toMatchObject({ hints: [] });
  });

  it('keeps the companion dismissal cap across a restart, per project and account', () => {
    const file = open();
    file.load(A);
    const store = (account: string) => ({ load: (p: string) => file.capTimes(account, p), save: (p: string, t: readonly number[]) => file.saveCapTimes(account, p, t) });
    const before = createDismissalLimit(() => now, store(A));
    for (let i = 0; i < COMPANION_DISMISSALS_MAX; i++) { now += 1000; before.record('gen-1', 'p1'); }
    expect(before.allowed('gen-1', 'p1')).toBe(false);
    expect(onDisk().caps).toEqual([{ p: 'p1', t: Array.from({ length: COMPANION_DISMISSALS_MAX }, (_, i) => T + 1000 * (i + 1)) }]);
    // Restart: a new file reader, a new limit and a new sign-in generation.
    const reopened = open();
    const after = createDismissalLimit(() => now, { load: p => reopened.capTimes(A, p), save: (p, t) => reopened.saveCapTimes(A, p, t) });
    expect(after.allowed('gen-2', 'p1')).toBe(false);
    expect(after.allowed('gen-2', 'p2')).toBe(true);
    expect(reopened.capTimes(B, 'p1')).toEqual([]);
    // The window rolls on: ten minutes after the first, one slot is free again.
    now = T + 10 * 60_000 + 1000;
    expect(after.allowed('gen-2', 'p1')).toBe(true);
    // A project id that is not an id is never stored.
    reopened.saveCapTimes(A, '/Users/sam/Glass Harbor', [now]);
    expect(JSON.stringify(onDisk())).not.toMatch(/Users/);
  });

  it('drops an entry whose event time is after its own expiry or far in the future, on save and on load', () => {
    const file = open();
    file.load(A);
    file.save(A, A, {
      hints: [
        { k: k(1), by: 'desktop', at: T - 5, exp: T + 60_000 },
        { k: k(2), by: 'companion', at: T + 120_000, exp: T + 60_000 },
        { k: k(3), by: 'desktop', at: T + AT_SKEW_MS + 1, exp: T + 3600_000 },
        { k: k(4), by: 'desktop', at: T + AT_SKEW_MS, exp: T + 3600_000 },
      ],
      events: [{ f: k(5), at: T, exp: T + 1000 }, { f: k(6), at: T + 5000, exp: T + 1000 }, { f: k(7), at: T + 24 * 3600_000, exp: T + 48 * 3600_000 }],
    });
    expect(onDisk().hints.map((row: { k: string }) => row.k)).toEqual([k(1), k(4)]);
    expect(onDisk().events.map((row: { f: string }) => row.f)).toEqual([k(5)]);
    // A file written by hand (or by an older build) with such rows: dropped on load, and the file is rewritten without them.
    const state = onDisk();
    fs.writeFileSync(path.join(dir, HINT_FILE_NAME), JSON.stringify({ ...state,
      hints: [...state.hints, { k: k(8), by: 'desktop', at: T + 10 * 24 * 3600_000, exp: T + 3600_000 }],
      events: [...state.events, { f: k(9), at: T + 3 * 60_000, exp: T + 3600_000 }] }));
    expect(open().load(A)).toMatchObject({ hints: [{ k: k(1) }, { k: k(4) }], events: [{ f: k(5) }] });
    expect(onDisk().hints).toHaveLength(2);
    expect(onDisk().events).toHaveLength(1);
  });

  it('removes temporary files a crash left behind, on the first read and on sign-out', () => {
    const file = open();
    file.load(A);
    file.save(A, A, { hints: [{ k: k(1), by: 'desktop', at: T, exp: T + 60_000 }], events: [] });
    const left = [`${HINT_FILE_NAME}.123.abcdef012345.tmp`, `${HINT_FILE_NAME}.9.000000000000.tmp`];
    for (const name of left) fs.writeFileSync(path.join(dir, name), '{"partial":');
    fs.writeFileSync(path.join(dir, 'other.json.1.tmp'), 'not ours');
    // A restart: the first read sweeps them, and the saved file is untouched.
    expect(open().load(A)).toMatchObject({ hints: [{ k: k(1) }] });
    expect(fs.readdirSync(dir).sort()).toEqual([HINT_FILE_NAME, 'other.json.1.tmp']);
    // Sign-out sweeps them too.
    for (const name of left) fs.writeFileSync(path.join(dir, name), '{"partial":');
    file.clear();
    expect(fs.readdirSync(dir)).toEqual(['other.json.1.tmp']);
  });

  it('does not read a file larger than any real one, and logs no content', () => {
    const big = JSON.stringify({ v: 1, account: A, salt: 'a'.repeat(32), hints: [{ k: k(1), by: 'desktop', at: T, exp: T + 60_000 }], events: [], caps: [],
      pad: '/Users/sam/Music/'.repeat(Math.ceil(HINT_FILE_MAX_BYTES / 17)) });
    expect(big.length).toBeGreaterThan(HINT_FILE_MAX_BYTES);
    fs.writeFileSync(path.join(dir, HINT_FILE_NAME), big);
    const file = open();
    expect(file.load(A)).toMatchObject({ account: A, hints: [], events: [] });
    expect(lines).toEqual(['[hint-dismissals] the file is too large to be saved dismissals; ignoring it']);
    // Replaced by a normal file with a new salt.
    expect(fs.statSync(path.join(dir, HINT_FILE_NAME)).size).toBeLessThan(1000);
    expect(onDisk().salt).not.toBe('a'.repeat(32));
  });

  it('writes nothing on a first load with nothing saved, and keeps that salt for the first save', () => {
    const file = open();
    const { salt } = file.load(A) as { salt: string };
    expect(fs.readdirSync(dir)).toEqual([]);
    // Loading again in the same run (a window reload) keeps the same salt, still without a file.
    expect((file.load(A) as { salt: string }).salt).toBe(salt);
    expect(fs.readdirSync(dir)).toEqual([]);
    file.save(A, A, { hints: [{ k: k(1), by: 'desktop', at: T, exp: T + 60_000 }], events: [] });
    expect(onDisk().salt).toBe(salt);
    // After sign-out the next account's first load writes nothing either.
    file.clear();
    file.load(B);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
