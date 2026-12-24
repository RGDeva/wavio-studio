import { describe, expect, it, vi } from 'vitest';
import { createPhoneHandoff, HANDOFF_TTL_MS, MAX_HANDOFF_ITEMS, previewActionFor, type HandoffRequest } from './phoneHandoff';

function store(projects: Record<string, string> = { local: 'Glass Harbor', other: 'Night Drive' }) {
  let clock = Date.parse('2026-12-24T10:00:00Z');
  let id = 0;
  const onChange = vi.fn();
  const live = { ...projects };
  const handoff = createPhoneHandoff({
    project: key => Object.prototype.hasOwnProperty.call(live, key) ? { name: live[key] } : null,
    now: () => clock, newId: () => `h${++id}`, onChange,
  });
  return { handoff, onChange, live, tick: (ms: number) => { clock += ms; } };
}

const note = (fields: Record<string, unknown> = {}, projectId = 'local'): HandoffRequest =>
  ({ kind: 'tool', tool: 'write_session_report', fields, projectId, deviceName: 'Sam’s iPhone' });

describe('phone hand-off store', () => {
  it('keeps a write as its desktop preview, with the phone name and time, and returns no token', () => {
    const { handoff } = store();
    const item = handoff.add(note({ reader: 'mix engineer' }));
    expect(item).toEqual({ id: 'h1', kind: 'tool', name: 'write_session_report', label: 'Save a session note for your mix engineer',
      projectId: 'local', projectName: 'Glass Harbor', deviceName: 'Sam’s iPhone', receivedAt: '2026-12-24T10:00:00.000Z' });
    const taken = handoff.take('h1');
    expect(taken).toEqual({ status: 'ready', item, action: { version: 1, tool: 'preview_session_report', arguments: { projectId: 'local', reader: 'mix engineer' } } });
    expect(JSON.stringify(taken)).not.toMatch(/approvalToken|token/i);
    expect(handoff.list()).toEqual([]);
  });

  it('keeps at most 10, newest first', () => {
    const { handoff, tick } = store();
    for (let i = 0; i < MAX_HANDOFF_ITEMS + 3; i++) {
      tick(1000);
      handoff.add({ kind: 'tool', tool: 'export_plugin_recipe', fields: { track: `Track ${i}` }, projectId: 'local' });
    }
    const rows = handoff.list();
    expect(rows).toHaveLength(MAX_HANDOFF_ITEMS);
    expect(rows[0].label).toBe('Save the Track 12 plugin chain recipe');
    expect(rows.at(-1)!.label).toBe('Save the Track 3 plugin chain recipe');
  });

  it('expires an item after 24 hours, for list and take alike', () => {
    const { handoff, tick } = store();
    handoff.add(note());
    tick(HANDOFF_TTL_MS - 1);
    expect(handoff.list()).toHaveLength(1);
    tick(1);
    expect(handoff.list()).toEqual([]);
    expect(handoff.take('h1')).toMatchObject({ status: 'not_found' });
  });

  it('dedupes by tool, arguments and project, keeping the newest time', () => {
    const { handoff, tick } = store();
    handoff.add(note());
    tick(60_000);
    handoff.add(note({ reader: 'mastering engineer' }));
    tick(60_000);
    const again = handoff.add(note())!;
    handoff.add(note({}, 'other'));
    const rows = handoff.list();
    expect(rows.map(row => [row.projectId, row.label])).toEqual([
      ['other', 'Save a session note'], ['local', 'Save a session note'], ['local', 'Save a session note for your mastering engineer']]);
    expect(rows[1]).toEqual(again);
    expect(again.receivedAt).toBe('2026-12-24T10:02:00.000Z');
  });

  it('forgets everything on reset (sign out and account switch) and says so', () => {
    const { handoff, onChange } = store();
    handoff.add(note());
    handoff.add({ kind: 'workflow', workflow: 'collaborator_handoff', options: { targetDaw: 'fl-studio' }, projectId: 'local' });
    onChange.mockClear();
    handoff.reset();
    expect(handoff.list()).toEqual([]);
    expect(handoff.take('h1')).toMatchObject({ status: 'not_found' });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('dismiss removes only that item', () => {
    const { handoff } = store();
    handoff.add(note());
    handoff.add(note({}, 'other'));
    expect(handoff.dismiss('h1')).toBe(true);
    expect(handoff.dismiss('h1')).toBe(false);
    expect(handoff.dismiss(42)).toBe(false);
    expect(handoff.list().map(row => row.id)).toEqual(['h2']);
  });

  it.each([
    [{ kind: 'tool', tool: 'open_in_ableton', fields: {}, projectId: 'local' }, 'acts at once on the desktop'],
    [{ kind: 'tool', tool: 'play_section', fields: {}, projectId: 'local' }, 'acts at once on the desktop'],
    [{ kind: 'tool', tool: 'find_room_contribution', fields: { author: 'Maya', track: 'Vox' }, projectId: 'local' }, 'acts at once on the desktop'],
    [{ kind: 'tool', tool: 'check_mix', fields: {}, projectId: 'local' }, 'a read-only tool'],
    [{ kind: 'tool', tool: 'toString', fields: {}, projectId: 'local' }, 'an inherited name'],
    [note({ approvalToken: 'secret' }), 'an approval token'],
    [note({ projectId: 'other' }), 'a projectId in fields'],
    [note({ since: 7 }), 'a non-string field'],
    [note({ reader: 'mix\u202eengineer' }), 'a hidden control character'],
    [note({ path: '/tmp/x' }), 'a field the preview schema refuses'],
    [{ kind: 'tool', tool: 'export_plugin_recipe', fields: {}, projectId: 'local' }, 'missing required track'],
    [note({}, 'gone'), 'a project that is not indexed'],
    [{ kind: 'workflow', workflow: 'release_preparation', options: {}, projectId: 'local' }, 'a read-only workflow'],
    [{ kind: 'workflow', workflow: 'collaborator_handoff', options: { runId: 'r', decision: 'approve' }, projectId: 'local' }, 'a workflow decision'],
    [{ kind: 'workflow', workflow: 'collaborator_handoff', options: { targetDaw: 'cubase' }, projectId: 'local' }, 'an unknown DAW'],
    [{ kind: 'workflow', workflow: 'nope', options: {}, projectId: 'local' }, 'an unknown workflow'],
  ] as Array<[HandoffRequest, string]>)('refuses to keep %j (%s)', request => {
    const { handoff, onChange } = store();
    expect(handoff.add(request)).toBeNull();
    expect(handoff.list()).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('keeps a workflow with a write or share step as a fresh proposal: no runId, decision or token', () => {
    const { handoff } = store();
    const item = handoff.add({ kind: 'workflow', workflow: 'collaborator_handoff', options: { targetDaw: 'fl-studio' }, projectId: 'local' })!;
    expect(item).toMatchObject({ kind: 'workflow', name: 'collaborator_handoff', label: 'Prepare a collaborator handoff', deviceName: 'your phone' });
    expect(handoff.take(item.id)).toMatchObject({ status: 'ready',
      action: { version: 1, tool: 'run_workflow', arguments: { projectId: 'local', workflow: 'collaborator_handoff', targetDaw: 'fl-studio' } } });
  });

  it('re-validates when taken: a project removed since the phone asked opens nothing and the item is gone', () => {
    const { handoff, live } = store();
    handoff.add(note());
    delete (live as Record<string, string>).local;
    expect(handoff.take('h1')).toEqual({ status: 'denied', reason: expect.stringContaining('no longer in this Studio library') });
    expect(handoff.list()).toEqual([]);
  });

  it('never gives the renderer a way to add, and only lets the receiver-side add take a plain request', () => {
    const { handoff } = store();
    expect(Object.keys(handoff).sort()).toEqual(['add', 'dismiss', 'list', 'reset', 'take']);
    expect(previewActionFor({ kind: 'tool', tool: 'create_private_link', fields: { allowDownload: 'true' }, projectId: 'local' }))
      .toEqual({ name: 'create_private_link', label: 'Create a private review link',
        action: { version: 1, tool: 'create_private_link', arguments: { projectId: 'local', allowDownload: 'true' } } });
    expect(previewActionFor({ kind: 'tool', tool: 'create_private_link', fields: {}, projectId: '' })).toEqual({ reason: 'No local project.' });
  });

  it('falls back to a plain phone name when the pairing name is missing or unsafe', () => {
    const { handoff } = store();
    expect(handoff.add({ ...note(), deviceName: 'x'.repeat(81) } as HandoffRequest)!.deviceName).toBe('your phone');
    expect(handoff.add({ ...note({ reader: 'producer' }), deviceName: 'Phone\u0007' } as HandoffRequest)!.deviceName).toBe('your phone');
  });
});
