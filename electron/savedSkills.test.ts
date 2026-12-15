import { expect, it, vi } from 'vitest';
import { createSavedSkillsService, formatSavedSkill, type SavedSkill } from './savedSkills';
import { createStudioActionExecutor, executeTypedStudioAction, typedStudioAction } from './studioActions';
import { copilotHistory } from '../src/lib/copilotHistory';

it('lets a projectless overlay navigate with one project, but does not guess when there are two', async () => {
  const text = "Take me to Maya's vocal note";
  const execute = vi.fn(async () => ({ status: 'opened_player' as const }));
  const vocal = { id: 'vocal-project', name: 'Glass Harbor' };
  const bass = { id: 'bass-project', name: 'Blue Tide' };
  expect(await executeTypedStudioAction(text, null, { projects: () => [vocal], execute }))
    .toMatchObject({ result: { status: 'opened_player' } });
  expect(execute).toHaveBeenCalledWith(typedStudioAction(text, 'vocal-project'));
  expect(await executeTypedStudioAction(text, null, { projects: () => [vocal, bass], execute }))
    .toMatchObject({ result: { status: 'ambiguous' } });
  expect(execute).toHaveBeenCalledOnce();
});

it.each(['Preview skill Bounce review', 'Run skill abcd'])('resolves a projectless overlay skill: %s', async text => {
  const projects = [{ id: 'glass', name: 'Glass Harbor' }, { id: 'blue', name: 'Blue Tide' }];
  const execute = vi.fn(async () => ({ status: 'expired' as const, reason: 'Test result' }));
  expect(await executeTypedStudioAction(text, null, { projects: () => projects.slice(0, 1), execute }))
    .toMatchObject({ tool: 'run_saved_skill', result: { status: 'expired' } });
  expect(execute).toHaveBeenCalledWith(typedStudioAction(text, 'glass'));
  expect(await executeTypedStudioAction(text, null, { projects: () => projects, execute }))
    .toMatchObject({ result: { status: 'ambiguous', reason: expect.stringContaining('Glass Harbor, Blue Tide') } });
  expect(execute).toHaveBeenCalledOnce();
});

it('saves skills per account, previews the declared action, and runs once via the shared action executor', async () => {
  const storage = new Map<string, SavedSkill[]>();
  let account: string | null = 'producer';
  let sequence = 0;
  let now = 0;
  const deps = {
    account: () => account,
    generation: () => 0,
    load: (owner: string) => storage.get(owner) ?? [],
    save: (owner: string, skills: SavedSkill[]) => { storage.set(owner, skills); },
    projectName: (id: string) => id === 'glass' ? 'Glass Harbor' : null,
    uuid: () => (++sequence).toString(16),
    now: () => now,
  };
  const draft = { name: 'Bounce review', kind: 'review_checklist', items: ['Check the vocal at 0:12'] };
  expect(createSavedSkillsService(deps).create(draft)).toMatchObject({ ok: true });
  const skills = createSavedSkillsService(deps);
  const navigateToComment = vi.fn();
  const execute = createStudioActionExecutor({ navigateToComment, playLatestMix: vi.fn(), runSavedSkill: skills.execute });
  expect(skills.list()).toHaveLength(1);
  const request = { tool: 'run_saved_skill', version: 1, arguments: { skillName: 'Bounce review', inputs: { projectId: 'glass' } } };
  expect(typedStudioAction('Preview skill Bounce review', 'glass')).toEqual(request);
  const response = await execute(request);
  expect(response).toMatchObject({
    status: 'preview',
    preview: {
      action: 'show_checklist', permissions: ['read_project'],
      inputSchema: { projectId: { type: 'string', required: true } },
      projectName: 'Glass Harbor', skill: draft,
    },
  });
  if (response.status !== 'preview') throw new Error('No preview');
  const localReply = formatSavedSkill(response);
  expect(localReply).toContain(draft.items[0]);
  const nextQuestion = { role: 'user', content: 'What changed?' };
  expect(copilotHistory([
    { role: 'user', content: 'Preview skill Bounce review', localOnly: true },
    { role: 'assistant', content: localReply, localOnly: true },
    nextQuestion,
  ])).toEqual([nextQuestion]);
  const run = typedStudioAction(`Run skill ${response.previewId}`, 'glass');
  account = 'different';
  expect(skills.list()).toEqual([]);
  expect(await execute(request)).toMatchObject({ status: 'not_found' });
  expect(await execute(run)).toMatchObject({ status: 'denied' });
  account = 'producer';
  expect(await execute(typedStudioAction(`Run skill ${response.previewId}`, 'other'))).toMatchObject({ status: 'denied' });
  expect(await execute(run)).toEqual({ status: 'executed', output: response.preview });
  expect(await execute(run)).toMatchObject({ status: 'expired' });
  const second = await execute(request);
  if (second.status !== 'preview') throw new Error('No second preview');
  now += 120_000;
  expect(await execute(typedStudioAction(`Run skill ${second.previewId}`, 'glass'))).toMatchObject({ status: 'expired' });
  account = null;
  expect(skills.list()).toEqual([]);
  expect(await execute(request)).toMatchObject({ status: 'denied' });
  expect(navigateToComment).not.toHaveBeenCalled();
});

it('previews and runs the sole saved export preset as an export checklist', async () => {
  let stored: SavedSkill[] = [];
  let account = 'producer';
  let sequence = 0;
  const skills = createSavedSkillsService({
    account: () => account, generation: () => 0,
    load: owner => owner === 'producer' ? stored : [],
    save: (_owner, rows) => { stored = rows; },
    projectName: id => id === 'glass' || id === 'blue' ? id : null,
    uuid: () => (++sequence).toString(16), now: () => 0,
  });
  skills.create({ name: 'Mix review', kind: 'review_checklist', items: ['Listen for clicks'] });
  const execute = createStudioActionExecutor({
    navigateToComment: vi.fn(), playLatestMix: vi.fn(), runSavedSkill: skills.execute,
  });
  const action = { version: 1, tool: 'show_export_checklist', arguments: { projectId: 'glass' } };
  const typed = typedStudioAction('Show my export checklist', 'glass');
  expect(typed).toEqual(action);
  expect(await execute(typed)).toMatchObject({ status: 'not_found' });
  const draft = { name: 'Mix export', kind: 'export_preset', items: ['Export WAV at 48 kHz'] };
  skills.create(draft);
  const review = await execute(typedStudioAction('Preview skill Mix review', 'glass'));
  const preview = await execute(action);
  if (review.status !== 'preview' || preview.status !== 'preview') throw new Error('Expected skill previews');
  expect(preview.preview).toMatchObject({ skill: draft, action: 'show_export_preset', permissions: ['read_project'] });
  const run = (previewId: string, projectId = 'glass') => execute({ ...action, arguments: { projectId, previewId } });
  expect(await run(review.previewId)).toMatchObject({ status: 'denied' });
  expect(await run(preview.previewId, 'blue')).toMatchObject({ status: 'denied' });
  account = 'guest';
  expect(await run(preview.previewId)).toMatchObject({ status: 'denied' });
  account = 'producer';
  expect(await run(preview.previewId)).toEqual({ status: 'executed', output: preview.preview });
  expect(await run(preview.previewId)).toMatchObject({ status: 'expired' });
  skills.create({ ...draft, name: 'Alt export' });
  expect(await execute(action)).toMatchObject({ status: 'ambiguous' });
});

it('displays preset or label items without granting caller-supplied permissions', () => {
  let stored: SavedSkill[] = [];
  const skills = createSavedSkillsService({
    account: () => 'producer', generation: () => 0,
    load: () => stored, save: (_owner, rows) => { stored = rows; },
    projectName: () => 'Glass Harbor', uuid: () => String(stored.length + 1), now: () => 0,
  });
  expect(skills.create({ name: 'Preset', kind: 'export_preset', items: ['WAV, 48 kHz'] })).toMatchObject({ ok: true });
  expect(skills.create({ name: 'Labels', kind: 'feedback_labels', items: ['Vocal', 'Balance'] })).toMatchObject({ ok: true });
  expect(skills.create({ name: 'Invalid', kind: 'feedback_labels', items: ['Vocal'], permissions: ['write_file'] })).toMatchObject({ ok: false });
  for (const [skillName, action] of [['Preset', 'show_export_preset'], ['Labels', 'show_feedback_labels']]) {
    expect(skills.execute(typedStudioAction(`Preview skill ${skillName}`, 'glass')))
      .toMatchObject({ status: 'preview', preview: { action, permissions: ['read_project'] } });
  }
  expect(skills.execute({ tool: 'run_saved_skill', arguments: { skillName: 'Preset', inputs: { projectId: 'glass', path: '/etc' } } }))
    .toMatchObject({ status: 'denied' });
});
