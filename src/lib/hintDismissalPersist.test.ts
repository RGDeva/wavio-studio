// Slice 33: hint dismissals survive a Studio restart. Each "run" below is a fresh copy of the window's modules
// (vi.resetModules), as after relaunching Studio, against main's real file module in a temporary folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HINT_FILE_NAME, createHintDismissalFile } from '../../electron/insights/hintDismissalFile';
import { companionHintId } from '../../electron/insights/currentHint';

const A = `acct_${'a'.repeat(20)}`;
const B = `acct_${'b'.repeat(20)}`;
// Near the real clock: a desktop dismissal made without a time is kept for a day from Date.now().
const T = Math.floor(Date.now() / 1000) * 1000;
const V5 = '/Users/sam/Music/Glass Harbor/Bounces/Glass Harbor Mix v5.wav';
const glass = { id: 'p1', project_name: 'Glass Harbor' };
const request = { projectId: 'p1', projectName: 'Glass Harbor' };
const calm = { busy: false, approvalPending: false, choicePending: false, inputHasText: false };
const digest = { type: 'return_digest', projectId: 'p1', total: 2, headline: 'Maya’s note at 1:12 is still open' };
const newerDigest = { ...digest, total: 3 };
const clean = { type: 'bounce_insight', projectId: 'p1', filePath: V5, fileName: 'Glass Harbor Mix v5.wav', integratedLufs: -14, truePeakDbtp: -1.5 };
const detected = { type: 'bounce_detected', projectId: 'p1', filePath: V5, role: 'mix' };

let dir: string;
let now: number;
let account: string | null;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wavi-hint-run-'));
  now = T;
  account = A;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** One Studio run: main's file module and a fresh window, wired as main.ts and remoteIntent.ts wire them. */
async function startStudio() {
  vi.resetModules();
  const file = createHintDismissalFile({ dir, now: () => now });
  const saves: unknown[] = [];
  const store = await import('./hintDismissalStore');
  const times = await import('./hintEventTime');
  const hints = await import('./proactiveHints');
  const companion = await import('./companionHint');
  const { matchAgentIntent } = await import('./agentIntent');
  const routes = (command: string) => { const intent = matchAgentIntent(command); return !!intent && 'tool' in intent; };
  let pendingSave: Promise<unknown> = Promise.resolve();
  store.setHintDismissalPersistence({
    load: async () => file.load(account),
    save: (forAccount, payload) => { saves.push(payload); return pendingSave = Promise.resolve(file.save(account, forAccount, payload)); },
  });
  await store.loadHintDismissals(() => now);
  let events: import('./proactiveHints').HintEvent[] = [];
  const arrive = (payload: unknown) => { events = hints.recordEvent(events, payload, times.hintEventTime(payload, now)); return events.at(-1)!.receivedAt; };
  const desktop = () => hints.deriveHint(events, { now, projects: [glass], dismissed: store.dismissedHintIds(),
    dismissedAt: store.companionHintDismissals(), quiet: calm, hasRoute: routes });
  const companionHints = () => companion.deriveCompanionHints(events, glass, now, routes, 4, store.hintDismissals());
  return { store, file, saves, arrive, desktop, companionHints, companion, events: () => events, settle: () => pendingSave };
}

describe('slice 33: hint dismissals survive a restart', () => {
  it('keeps a desktop dismissal after a restart for the same content only, and the same event\'s companion id is unchanged', async () => {
    const run1 = await startStudio();
    const at = run1.arrive(digest);
    expect(run1.desktop()?.id).toBe('digest:p1');
    const idBefore = companionHintId('p1', 'digest:p1', at);
    expect(run1.store.dismissHint('digest:p1', at)).toBe(true);
    await run1.settle();
    // Quit and relaunch two minutes later: the same digest arrives again.
    now = T + 120_000;
    const run2 = await startStudio();
    const again = run2.arrive(digest);
    expect(again).toBe(at);
    expect(companionHintId('p1', 'digest:p1', again)).toBe(idBefore);
    expect(run2.desktop()).toBeNull();
    expect(run2.companionHints()).toEqual([]);
    expect(run2.companion.answerCompanionHint(run2.events(), request, now)?.dismissedBy).toBe('desktop');
    // After a restart a saved desktop dismissal covers only content identical to the event it dismissed: a digest with
    // new content is a new hint, on the desktop and in the companion.
    now = T + 180_000;
    run2.arrive(newerDigest);
    expect(run2.desktop()?.id).toBe('digest:p1');
    expect(run2.companionHints().map(hint => hint.id)).toEqual(['digest:p1']);
    expect(run2.store.desktopHides('digest:p1', now)).toBeNull();
  });

  it('keeps the composer\'s by-id rule within a run: a later digest with new content stays quiet on the desktop', async () => {
    const run1 = await startStudio();
    const at = run1.arrive(digest);
    expect(run1.store.dismissHint('digest:p1', at)).toBe(true);
    now = T + 60_000;
    run1.arrive(newerDigest);
    expect(run1.desktop()).toBeNull();
    expect(run1.store.desktopHides('digest:p1', now)).toBe('desktop');
    expect(run1.companionHints().map(hint => hint.id)).toEqual(['digest:p1']);
    // And the same in the run after a restart, for a dismissal made in that run.
    await run1.settle();
    now = T + 120_000;
    const run2 = await startStudio();
    const later = run2.arrive(newerDigest);
    expect(run2.desktop()?.id).toBe('digest:p1');
    run2.store.dismissHint('digest:p1', later);
    now = T + 180_000;
    run2.arrive({ ...digest, total: 4 });
    expect(run2.desktop()).toBeNull();
  });

  it('after a restart, shows a re-render over the same file that now clips, though the clean one was dismissed on the desktop', async () => {
    const run1 = await startStudio();
    run1.arrive(detected);
    now = T + 500;
    run1.arrive(clean);
    now = T + 5000;
    const shown = run1.desktop();
    expect(shown?.id).toBe(`bounce:${V5}`);
    const at = run1.companionHints()[0].at;
    expect(run1.store.dismissHint(shown!.id, at)).toBe(true);
    await run1.settle();
    now = T + 60_000;
    const run2 = await startStudio();
    run2.arrive(detected);
    now = T + 60_500;
    run2.arrive({ ...clean, integratedLufs: -8.1, truePeakDbtp: 0.4, clipping: { runs: 3, samples: 9 } });
    now = T + 65_000;
    expect(run2.desktop()?.id).toBe(`bounce:${V5}`);
    expect(run2.companionHints()[0]?.id).toBe(`bounce:${V5}`);
  });

  it('after a restart, shows a plain bounce over the same file again rather than guess it is the one dismissed', async () => {
    const run1 = await startStudio();
    const at = run1.arrive(detected);
    now = T + 5000;
    expect(run1.desktop()?.id).toBe(`bounce:${V5}`);
    run1.store.dismissHint(`bounce:${V5}`, at);
    await run1.settle();
    now = T + 60_000;
    const run2 = await startStudio();
    expect(run2.arrive(detected)).toBe(now);
    now = T + 65_000;
    expect(run2.desktop()?.id).toBe(`bounce:${V5}`);
  });

  it('keeps a companion dismissal for its event only, and lets a new event\'s hint show after the restart', async () => {
    const run1 = await startStudio();
    const at = run1.arrive(digest);
    const shown = run1.companionHints()[0];
    expect(shown).toMatchObject({ id: 'digest:p1', at });
    expect(run1.companion.answerDismissHint(run1.events(), { ...request, composerId: shown.id, at: shown.at }, now)).toEqual({ outcome: 'dismissed' });
    expect(run1.desktop()).toBeNull();
    await run1.settle();
    now = T + 60_000;
    const run2 = await startStudio();
    expect(run2.arrive(digest)).toBe(at);
    expect(run2.desktop()).toBeNull();
    expect(run2.companionHints()).toEqual([]);
    expect(run2.companion.answerCompanionHint(run2.events(), request, now)?.dismissedBy).toBe('companion');
    expect(run2.store.hintDismissalOrigins('digest:p1', at)).toEqual(['companion']);
    expect(run2.companion.answerDismissHint(run2.events(), { ...request, composerId: 'digest:p1', at }, now)).toEqual({ outcome: 'already', by: 'companion' });
    // The next digest (other content) is a new hint on both surfaces, as without a restart.
    now = T + 120_000;
    run2.arrive(newerDigest);
    expect(run2.desktop()?.id).toBe('digest:p1');
    expect(run2.companionHints()[0]?.id).toBe('digest:p1');
  });

  it('gives a saved event time back once: the same content arriving again later in that run is news again', async () => {
    const run1 = await startStudio();
    const at = run1.arrive(digest);
    run1.store.dismissHint('digest:p1', at, 'companion', undefined, now);
    await run1.settle();
    now = T + 30_000;
    const run2 = await startStudio();
    expect(run2.arrive(digest)).toBe(at);
    now = T + 90_000;
    expect(run2.arrive(digest)).toBe(now);
    expect(run2.companionHints()[0]?.at).toBe(now);
  });

  it('treats a bounce after a restart as a new bounce: a plain bounce notice never matches the one dismissed before', async () => {
    const run1 = await startStudio();
    run1.arrive(detected);
    now = T + 500;
    run1.arrive(clean);
    now = T + 5000;
    const shown = run1.companionHints()[0];
    expect(shown.id).toBe(`bounce:${V5}`);
    expect(run1.companion.answerDismissHint(run1.events(), { ...request, composerId: shown.id, at: shown.at }, now)).toEqual({ outcome: 'dismissed' });
    expect(run1.desktop()).toBeNull();
    await run1.settle();
    now = T + 60_000;
    const run2 = await startStudio();
    expect(run2.arrive(detected)).toBe(now);
    now = T + 60_500;
    run2.arrive({ ...clean, integratedLufs: -8.1, truePeakDbtp: 0.4, clipping: { runs: 3, samples: 9 } });
    now = T + 65_000;
    expect(run2.desktop()?.id).toBe(`bounce:${V5}`);
    expect(run2.companionHints()[0]?.id).toBe(`bounce:${V5}`);
  });

  it('lets a companion dismissal lapse with its event: after ten minutes the same event is new again', async () => {
    const run1 = await startStudio();
    const at = run1.arrive(digest);
    run1.store.dismissHint('digest:p1', at, 'companion', { projectName: 'Glass Harbor', text: 'x' }, now);
    await run1.settle();
    now = T + 11 * 60_000;
    const run2 = await startStudio();
    expect(run2.arrive(digest)).toBe(now);
    expect(run2.desktop()?.id).toBe('digest:p1');
    expect(JSON.parse(fs.readFileSync(path.join(dir, HINT_FILE_NAME), 'utf8')).hints).toEqual([]);
  });

  it('reports both surfaces after a restart, and a desktop dismissal lapses after a day', async () => {
    const run1 = await startStudio();
    const at = run1.arrive(digest);
    run1.store.dismissHint('digest:p1', at, 'companion', undefined, now);
    run1.store.dismissHint('digest:p1', at);
    await run1.settle();
    now = T + 60_000;
    const run2 = await startStudio();
    run2.arrive(digest);
    expect(run2.companion.answerCompanionHint(run2.events(), request, now)?.dismissedBy).toBe('both');
    expect(run2.store.desktopHides('digest:p1', at)).toBe('desktop');
    expect(run2.companion.answerDismissHint(run2.events(), { ...request, composerId: 'digest:p1', at }, now)).toEqual({ outcome: 'already', by: 'desktop' });
    now = T + 25 * 3600_000;
    const run3 = await startStudio();
    run3.arrive(digest);
    expect(run3.desktop()?.id).toBe('digest:p1');
  });

  it('saves no path, name, hint text or event content, only salted hashes and times', async () => {
    const run1 = await startStudio();
    run1.arrive(detected);
    now = T + 500;
    run1.arrive(clean);
    now = T + 5000;
    const shown = run1.companionHints()[0];
    run1.companion.answerDismissHint(run1.events(), { ...request, composerId: shown.id, at: shown.at }, now);
    run1.store.dismissHint(shown.id, shown.at);
    await run1.settle();
    const text = fs.readFileSync(path.join(dir, HINT_FILE_NAME), 'utf8');
    expect(text).not.toMatch(/Users|Glass|Harbor|Maya|\.wav|bounce|digest|p1|LUFS/i);
    const saved = JSON.parse(text);
    expect(saved.hints.map((row: Record<string, unknown>) => Object.keys(row).sort().join())).toEqual(['at,by,exp,k', 'at,by,exp,k']);
    for (const row of [...saved.hints, ...saved.events]) expect(row.k ?? row.f).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(run1.saves)).not.toMatch(/Users|Glass|\.wav/);
  });

  it('clears on sign-out and account switch, and never applies one account\'s dismissals to another', async () => {
    const run1 = await startStudio();
    const at = run1.arrive(digest);
    run1.store.dismissHint('digest:p1', at);
    await run1.settle();
    // Account switch: main deletes the file and has the new account; the window clears and loads again.
    run1.file.clear();
    account = B;
    run1.store.clearHintDismissals();
    await run1.store.loadHintDismissals(() => now);
    expect(run1.store.dismissedHintIds().has('digest:p1')).toBe(false);
    expect(run1.desktop()?.id).toBe('digest:p1');
    // B restarts: nothing of A's.
    now = T + 60_000;
    const run2 = await startStudio();
    run2.arrive(digest);
    expect(run2.desktop()?.id).toBe('digest:p1');
    // A file left by A (say Studio crashed before the sign-out finished) is never read for B.
    account = A;
    const run3 = await startStudio();
    run3.store.dismissHint('digest:p1', run3.arrive(digest));
    await run3.settle();
    account = B;
    const run4 = await startStudio();
    run4.arrive(digest);
    expect(run4.desktop()?.id).toBe('digest:p1');
    // Signed out: nothing is loaded and nothing is saved.
    account = null;
    const run5 = await startStudio();
    run5.store.dismissHint('digest:p1', run5.arrive(digest));
    expect(run5.saves).toEqual([]);
  });

  it('never saves a dismissal made while signed out under the account that signs in next', async () => {
    account = null;
    const run1 = await startStudio();
    const at = run1.arrive(digest);
    expect(run1.store.dismissHint('digest:p1', at, 'companion', undefined, now)).toBe(true);
    run1.store.dismissHint('digest:p1', at);
    expect(run1.saves).toEqual([]);
    // B signs in: main sends the account, the window clears and loads B's (empty) saved ones.
    account = B;
    run1.store.clearHintDismissals();
    await run1.store.loadHintDismissals(() => now);
    expect(run1.saves).toEqual([]);
    // Even a sign-in that only loads (no clear first) does not carry them over.
    vi.resetModules();
    account = null;
    const store = (await import('./hintDismissalStore'));
    const file = createHintDismissalFile({ dir, now: () => now });
    const saves: unknown[] = [];
    store.setHintDismissalPersistence({ load: async () => file.load(account), save: async (forAccount, payload) => { saves.push(payload); return file.save(account, forAccount, payload); } });
    await store.loadHintDismissals(() => now);
    store.dismissHint('digest:p1', at);
    account = B;
    await store.loadHintDismissals(() => now);
    expect(saves).toEqual([]);
    now = T + 60_000;
    const run2 = await startStudio();
    expect(run2.arrive(digest)).toBe(now);
    expect(run2.desktop()?.id).toBe('digest:p1');
  });

  it('saves a dismissal made before the saved ones were read, once they are', async () => {
    vi.resetModules();
    const file = createHintDismissalFile({ dir, now: () => now });
    const store = await import('./hintDismissalStore');
    const times = await import('./hintEventTime');
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    store.setHintDismissalPersistence({ load: async () => { await gate; return file.load(account); }, save: async (forAccount, payload) => file.save(account, forAccount, payload) });
    const loading = store.loadHintDismissals(() => now);
    const at = times.hintEventTime(digest, now);
    store.dismissHint('digest:p1', at);
    release();
    await loading;
    await new Promise(resolve => setTimeout(resolve, 0));
    now = T + 60_000;
    const run2 = await startStudio();
    expect(run2.arrive(digest)).toBe(at);
    expect(run2.desktop()).toBeNull();
  });

  it('starts empty, without throwing, when the saved state cannot be read', async () => {
    fs.writeFileSync(path.join(dir, HINT_FILE_NAME), 'not json at all');
    const run1 = await startStudio();
    run1.arrive(digest);
    expect(run1.desktop()?.id).toBe('digest:p1');
    vi.resetModules();
    const store = await import('./hintDismissalStore');
    for (const answer of [null, 'x', { account: A, salt: 'nope' }, { account: '/Users/sam', salt: 'a'.repeat(32) }]) {
      store.setHintDismissalPersistence({ load: async () => answer, save: async () => true });
      await expect(store.loadHintDismissals()).resolves.toBeUndefined();
      expect(store.dismissHint('digest:p1', T + Math.random())).toBe(true);
      store.clearHintDismissals();
    }
    store.setHintDismissalPersistence({ load: async () => { throw new Error('gone'); }, save: async () => { throw new Error('gone'); } });
    await expect(store.loadHintDismissals()).resolves.toBeUndefined();
  });
});
