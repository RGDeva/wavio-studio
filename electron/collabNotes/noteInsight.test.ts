import { describe, expect, it } from 'vitest';
import type { ReviewNote, ReviewNotesResult, ReviewVersion } from '../reviewNotes';
import { NOTE_RATE_MS, createNoteInsight, noteClock, shortText, type NoteInsightEvent } from './noteInsight';

/** A hand-driven clock and timer list, so the rate window is exact. */
function harness() {
  let clock = 1_000_000;
  let nextId = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const sent: NoteInsightEvent[] = [];
  const logs: string[] = [];
  const insight = createNoteInsight({
    now: () => clock,
    setTimer: (run, ms) => { const id = ++nextId; timers.set(id, { at: clock + ms, run }); return id; },
    clearTimer: id => { timers.delete(id as number); },
    send: event => { sent.push(event); },
    log: message => { logs.push(message); },
  });
  const advance = (ms: number) => {
    const end = clock + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      clock = due[1].at;
      due[1].run();
    }
    clock = end;
  };
  /** One answer of the window's review:listNotes read, as main passes it through. */
  const read = (projectId: string, answer: ReviewNotesResult) =>
    insight.observe(projectId, Promise.resolve(structuredClone(answer)), result => result.status === 'ok' ? result.versions : null);
  const ok = (versions: ReviewVersion[]): ReviewNotesResult => ({ status: 'ok', versions });
  return { insight, sent, logs, advance, read, ok };
}

const note = (commentId: string, extra: Partial<ReviewNote> = {}): ReviewNote =>
  ({ commentId, author: 'Maya', text: `note ${commentId}`, timestampSeconds: 72, ...extra });
const v3 = (notes: ReviewNote[]): ReviewVersion => ({ versionId: 'pv-3', versionNumber: 3, notes });

describe('Note Insight', () => {
  it('never reports a note it forgot for room on a project with more notes than it keeps', async () => {
    const h = harness();
    // One more note than the per-project cap, each with its own creation time.
    const many = Array.from({ length: 5001 }, (_, index) => note(`c${index}`, { createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString() }));
    for (let pass = 0; pass < 3; pass++) {
      await h.read('p1', h.ok([v3(many)]));
      h.advance(NOTE_RATE_MS);
    }
    expect(h.sent).toEqual([]);
    // A note left after all of them is still news.
    await h.read('p1', h.ok([v3([...many, note('fresh', { createdAt: '2026-12-24T10:00:00.000Z', text: 'new idea' })])]));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ count: 1, notes: [{ text: 'new idea' }] });
    // Without creation times a forgotten note is still not reported again.
    const untimed = harness();
    const plain = Array.from({ length: 5002 }, (_, index) => note(`u${index}`));
    for (let pass = 0; pass < 3; pass++) {
      await untimed.read('p1', untimed.ok([v3(plain)]));
      untimed.advance(NOTE_RATE_MS);
    }
    expect(untimed.sent).toEqual([]);
  });

  it('records the notes already there on the first answer and never hints about them', async () => {
    const h = harness();
    await h.read('p1', h.ok([v3([note('c1'), note('c2', { author: 'Jordan' })])]));
    await h.read('p1', h.ok([v3([note('c1'), note('c2', { author: 'Jordan' })])]));
    expect(h.sent).toEqual([]);
  });

  it('passes every answer through unchanged, good or not', async () => {
    const h = harness();
    const answer = h.ok([v3([note('c1')])]);
    expect(await h.read('p1', answer)).toEqual(answer);
    expect(await h.read('p1', { status: 'unavailable' })).toEqual({ status: 'unavailable' });
    // A watcher that throws never breaks the read it rides on.
    expect(await h.insight.observe('p1', Promise.resolve('raw'), () => { throw new Error('boom'); })).toBe('raw');
  });

  it('hints once a collaborator leaves a new note, carrying only what the hint shows', async () => {
    const h = harness();
    await h.read('p1', h.ok([v3([note('c1')])]));
    await h.read('p1', h.ok([v3([note('c1'), note('c2', { timestampSeconds: 72.9, text: 'vocal too loud in the chorus' })])]));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({
      type: 'note_insight', projectId: 'p1', author: 'Maya', versionId: 'pv-3', versionNumber: 3, count: 1,
      notes: [{ seconds: 72.9, text: 'vocal too loud in the chorus' }],
    });
    expect(h.sent[0].key).toMatch(/^[0-9a-f]{12}$/);
    // No comment ids, player URLs or other fields cross to the renderer.
    expect(Object.keys(h.sent[0]).sort()).toEqual(['author', 'count', 'key', 'measuredAt', 'notes', 'projectId', 'type', 'versionId', 'versionNumber']);
    expect(JSON.stringify(h.sent[0])).not.toContain('c2');
    // The log carries a count, never a name or a note.
    expect(h.logs.every(line => !/Maya|vocal|c2/.test(line))).toBe(true);
  });

  it('ignores the producer’s own notes and resolved notes, and remembers them so they never come back', async () => {
    const h = harness();
    await h.read('p1', h.ok([v3([])]));
    await h.read('p1', h.ok([v3([note('own', { authorIsViewer: true }), note('done', { resolved: true })])]));
    expect(h.sent).toEqual([]);
    // Reopened on the server later: still the same comment, not news.
    await h.read('p1', h.ok([v3([note('own'), note('done', { resolved: false })])]));
    expect(h.sent).toEqual([]);
  });

  it('groups a burst: notes found together are one hint, and notes inside the rate window wait and go out together', async () => {
    const h = harness();
    await h.read('p1', h.ok([v3([])]));
    await h.read('p1', h.ok([v3([note('a', { timestampSeconds: 160 }), note('b', { timestampSeconds: 72 }), note('c', { timestampSeconds: 30 })])]));
    expect(h.sent).toHaveLength(1);
    // The earliest moments first, two named, the rest counted.
    expect(h.sent[0].count).toBe(3);
    expect(h.sent[0].notes.map(n => n.seconds)).toEqual([30, 72]);

    const earlier = [note('a'), note('b'), note('c')];
    h.advance(20_000);
    await h.read('p1', h.ok([v3([...earlier, note('d', { timestampSeconds: 200 })])]));
    h.advance(20_000);
    await h.read('p1', h.ok([v3([...earlier, note('d', { timestampSeconds: 200 }), note('e', { timestampSeconds: 190 })])]));
    expect(h.sent).toHaveLength(1);
    h.advance(NOTE_RATE_MS);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toMatchObject({ count: 2, notes: [{ seconds: 190 }, { seconds: 200 }] });
  });

  it('keeps authors and versions apart', async () => {
    const h = harness();
    await h.read('p1', h.ok([v3([]), { versionId: 'pv-2', versionNumber: 2, notes: [] }]));
    await h.read('p1', h.ok([v3([note('m'), note('j', { author: '  Jordan   Lee ' })]), { versionId: 'pv-2', versionNumber: 2, notes: [note('old-v')] }]));
    expect(h.sent.map(e => [e.author, e.versionNumber]).sort()).toEqual([['Jordan Lee', 3], ['Maya', 2], ['Maya', 3]]);
  });

  it('learns nothing from a failed read: no baseline, no hint, and the next good answer is the baseline', async () => {
    const h = harness();
    for (const status of ['unavailable', 'denied', 'not_found'] as const) await h.read('p1', { status });
    await h.read('p1', h.ok([v3([note('before')])]));
    expect(h.sent).toEqual([]);
    await h.read('p1', h.ok([v3([note('before')])]));
    await h.read('p1', { status: 'unavailable' });
    await h.read('p1', h.ok([v3([note('before'), note('after')])]));
    expect(h.sent).toHaveLength(1);
  });

  it('keeps projects apart: a baseline in one project is not a baseline in another', async () => {
    const h = harness();
    await h.read('p1', h.ok([v3([])]));
    await h.read('p2', h.ok([v3([note('x')])]));
    expect(h.sent).toEqual([]);
    await h.read('p2', h.ok([v3([note('x'), note('y')])]));
    expect(h.sent.map(e => e.projectId)).toEqual(['p2']);
  });

  it('sends nothing from an answer that was in flight when the session was reset, and starts a fresh baseline', async () => {
    const h = harness();
    await h.read('p1', h.ok([v3([])]));
    let release!: (answer: ReviewNotesResult) => void;
    const inFlight = h.insight.observe('p1', new Promise<ReviewNotesResult>(resolve => { release = resolve; }),
      result => result.status === 'ok' ? result.versions : null);
    h.insight.reset();
    release(h.ok([v3([note('late')])]));
    expect(await inFlight).toEqual(h.ok([v3([note('late')])]));
    expect(h.sent).toEqual([]);
    // After the reset the first answer is a baseline again, so the note left meanwhile is not news either.
    await h.read('p1', h.ok([v3([note('late')])]));
    expect(h.sent).toEqual([]);
    await h.read('p1', h.ok([v3([note('late'), note('next')])]));
    expect(h.sent).toHaveLength(1);
  });

  it('drops a held group on an account switch, so the old account’s notes are never shown to the new one', async () => {
    const h = harness();
    await h.read('p1', h.ok([v3([])]));
    await h.read('p1', h.ok([v3([note('a')])]));
    await h.read('p1', h.ok([v3([note('a'), note('b')])]));
    expect(h.sent).toHaveLength(1);
    h.insight.reset();
    h.advance(NOTE_RATE_MS);
    expect(h.sent).toHaveLength(1);
    // The new account's projects start from a baseline too.
    await h.read('p1', h.ok([v3([note('x', { author: 'Sam' })])]));
    expect(h.sent).toHaveLength(1);
  });

  it('cuts note text at 60 characters with an ellipsis and writes times as play_section reads them', () => {
    const long = 'the vocal is way too loud in the second chorus and the hats feel harsh after the drop';
    const cut = shortText(long);
    expect(Array.from(cut)).toHaveLength(60);
    expect(cut).toBe('the vocal is way too loud in the second chorus and the hats\u2026');
    expect(shortText('  short\n\tnote  ')).toBe('short note');
    expect(shortText('a'.repeat(60))).toBe('a'.repeat(60));
    // Emoji are not split in half.
    expect(shortText('\u{1F3A4}'.repeat(70)).endsWith('\u{1F3A4}\u2026')).toBe(true);
    expect(noteClock(72.9)).toBe('1:12');
    expect(noteClock(5)).toBe('0:05');
    expect(noteClock(3600)).toBe('60:00');
  });
});
