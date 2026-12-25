import { describe, expect, it } from 'vitest';
import { matchAgentIntent } from '../../src/lib/agentIntent';
import { companionHintId, currentHint, type CurrentHintDeps } from './currentHint';
import { createAgentCommandExecutor } from '../agentCommands';

const PATH = '/Users/sam/Music/Glass Harbor/Bounces/Glass Harbor Mix v5.wav';
const followup = {
  id: 'followup:p1:c1:bbbbbbbbbbbb', event: 'followup_insight', projectId: 'p1',
  text: "Glass Harbor Mix v5.wav after Maya's note at 1:12: that section is 8.0 LU quieter than v4. Draft a reply?",
  command: "Draft a reply to Maya's note",
  reason: "Studio measured Glass Harbor Mix v5.wav against the file it published as v4, around Maya's note at 1:12.",
};
const input = { projectId: 'p1', projectName: 'Glass Harbor' };
const deps = (answer: unknown, overrides: Partial<CurrentHintDeps> = {}): CurrentHintDeps => ({
  read: async () => answer,
  matchIntent: async text => matchAgentIntent(text),
  current: () => true,
  ...overrides,
});

describe('current_hint', () => {
  it('returns the composer hint with an opaque id, its event, and a command that names the project', async () => {
    const result = await currentHint(deps({ hint: followup }), input);
    expect(result).toEqual({
      summary: followup.text,
      evidence: [followup.reason],
      next: ["Draft a reply to Maya's note on Glass Harbor"],
      hint: { id: companionHintId('p1', followup.id), event: 'followup_insight' },
    });
    expect((result as { hint: { id: string } }).hint.id).toMatch(/^hint_[0-9a-f]{16}$/);
    // The id hides the composer id, which carries a checksum prefix (or, for a bounce, a path).
    expect(JSON.stringify(result)).not.toMatch(/bbbbbbbbbbbb|\/Users\//);
  });

  it('keeps the same id while the hint is the same, and a different one for another hint or project', () => {
    expect(companionHintId('p1', followup.id)).toBe(companionHintId('p1', followup.id));
    expect(companionHintId('p1', followup.id)).not.toBe(companionHintId('p2', followup.id));
    expect(companionHintId('p1', `bounce:${PATH}`)).not.toBe(companionHintId('p1', followup.id));
  });

  it('says so honestly when there is no hint', async () => {
    const result = await currentHint(deps({ hint: null }), input);
    expect(result).toEqual({ summary: expect.stringMatching(/^No hint for Glass Harbor right now\. /), evidence: [], next: [] });
    expect('hint' in result).toBe(false);
  });

  it('scopes the composer commands to the project, through the matcher', async () => {
    const scoped = async (command: string) => ((await currentHint(deps({ hint: { ...followup, id: 'x:1', event: 'bounce_detected', command } }), input)) as { next: string[] }).next;
    expect(await scoped('Check the latest mix')).toEqual(['Check the latest mix in Glass Harbor']);
    expect(await scoped('What should I fix next?')).toEqual(['What should I fix next in Glass Harbor?']);
    expect(await scoped('Check \u201cGlass Harbor Master.wav\u201d for distribution')).toEqual(['Check \u201cGlass Harbor Master.wav\u201d for distribution in Glass Harbor']);
    // Already naming this project: offered as it is.
    expect(await scoped('Play from 1:12 in Glass Harbor')).toEqual(['Play from 1:12 in Glass Harbor']);
    // No phrase that carries a project for these tools, another project, or a pronoun: no command.
    expect(await scoped('Which plugins am I missing?')).toEqual([]);
    expect(await scoped('Compare this version with the previous one')).toEqual([]);
    expect(await scoped('Check the latest mix in Night Drive')).toEqual([]);
    expect(await scoped("Draft a reply to her note")).toEqual([]);
    expect(await scoped('not a command at all')).toEqual([]);
    expect(await scoped('Check the latest mix | Create a private link')).toEqual([]);
  });

  it('drops the command when the project name would not route back to it', async () => {
    const odd = await currentHint(deps({ hint: followup }), { projectId: 'p1', projectName: 'The \u201cMix\u201d' });
    expect((odd as { next: string[] }).next).toEqual([]);
    const noMatcher = await currentHint(deps({ hint: followup }, { matchIntent: undefined }), input);
    expect((noMatcher as { next: string[] }).next).toEqual([]);
    const throwing = await currentHint(deps({ hint: followup }, { matchIntent: async () => { throw new Error('no window'); } }), input);
    expect((throwing as { next: string[]; summary: string }).next).toEqual([]);
    expect(await currentHint(deps({ hint: { ...followup, command: null } }), input)).toMatchObject({ next: [] });
  });

  it('refuses anything that is not exactly a hint for this project', async () => {
    const refused = async (answer: unknown) => (await currentHint(deps(answer), input) as { status?: string }).status;
    expect(await refused(null)).toBe('unavailable');
    expect(await refused({})).toBe('unavailable');
    expect(await refused({ hint: { ...followup, projectId: 'p2' } })).toBe('unavailable');
    expect(await refused({ hint: { ...followup, event: 'copilot_tool' } })).toBe('unavailable');
    expect(await refused({ hint: { ...followup, text: '' } })).toBe('unavailable');
    expect(await refused({ hint: { ...followup, text: 'x'.repeat(601) } })).toBe('unavailable');
    expect(await refused({ hint: { ...followup, command: 5 } })).toBe('unavailable');
    expect(await refused({ hint: 'followup' })).toBe('unavailable');
  });

  it('never shows a path: a text with one is refused, a reason with one is left out', async () => {
    expect(await currentHint(deps({ hint: { ...followup, text: `New bounce: ${PATH}. Check it?` } }), input)).toMatchObject({ status: 'unavailable' });
    expect(await currentHint(deps({ hint: { ...followup, text: 'New bounce: C:\\Music\\a.wav. Check it?' } }), input)).toMatchObject({ status: 'unavailable' });
    expect(await currentHint(deps({ hint: { ...followup, reason: `Studio saw ${PATH} land.` } }), input)).toMatchObject({ evidence: [] });
  });

  it('is unavailable when the window does not answer or the session changes', async () => {
    expect(await currentHint(deps(null, { read: async () => { throw new Error('No Studio window'); } }), input))
      .toMatchObject({ status: 'unavailable', reason: expect.stringMatching(/window did not answer/) });
    expect(await currentHint(deps({ hint: followup }, { current: () => false }), input)).toMatchObject({ status: 'unavailable' });
  });
});

describe('current_hint through the executor', () => {
  const executor = (currentHintRead?: (projectId: string, projectName: string) => Promise<unknown>) => createAgentCommandExecutor({
    session: () => 'session-1',
    project: id => (id === 'p1' ? { name: 'Glass Harbor', source: '/Users/sam/Music/Glass Harbor/Glass Harbor.als' } : null),
    versions: () => [], files: () => [], package: async () => null,
    matchIntent: async text => matchAgentIntent(text),
    currentHint: currentHintRead,
  });

  it('verifies the hint for the named project and asks the window about that project only', async () => {
    const asked: string[] = [];
    const result = await executor(async (projectId, projectName) => { asked.push(`${projectId}:${projectName}`); return { hint: followup }; })
      ('current_hint', { projectId: 'p1' });
    expect(asked).toEqual(['p1:Glass Harbor']);
    expect(result).toEqual({ status: 'verified', receipt: {
      tool: 'current_hint', projectId: 'p1', summary: followup.text, evidence: [followup.reason],
      nextCommands: ["Draft a reply to Maya's note on Glass Harbor"], hint: { id: companionHintId('p1', followup.id), event: 'followup_insight' },
    } });
  });

  it('has no hint field and no next commands when there is nothing to say', async () => {
    const result = await executor(async () => ({ hint: null }))('current_hint', { projectId: 'p1' });
    expect(result).toEqual({ status: 'verified', receipt: { tool: 'current_hint', projectId: 'p1', summary: expect.stringMatching(/^No hint for Glass Harbor/), evidence: [] } });
  });

  it('refuses the phone, an unknown project, and a Studio without the window reader', async () => {
    expect(await executor(async () => ({ hint: followup }))('current_hint', { projectId: 'p1' }, { remote: true })).toMatchObject({ status: 'denied' });
    expect(await executor(async () => ({ hint: followup }))('current_hint', { projectId: 'p9' })).toMatchObject({ status: 'not_found' });
    expect(await executor()('current_hint', { projectId: 'p1' })).toMatchObject({ status: 'unavailable', reason: 'Studio’s hints are unavailable.' });
  });
});
