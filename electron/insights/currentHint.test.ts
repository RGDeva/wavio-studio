import { describe, expect, it, vi } from 'vitest';
import { matchAgentIntent } from '../../src/lib/agentIntent';
import { CURRENT_HINT_BUDGET_MS, DISMISSED_PATTERN, companionHintId, currentHint, parseDismissed, type CurrentHintDeps } from './currentHint';
import { createAgentCommandExecutor } from '../agentCommands';

const PATH = '/Users/sam/Music/Glass Harbor/Bounces/Glass Harbor Mix v5.wav';
const followup = {
  id: 'followup:p1:c1:bbbbbbbbbbbb', event: 'followup_insight', projectId: 'p1',
  text: "Glass Harbor Mix v5.wav after Maya's note at 1:12: that section is 8.0 LU quieter than v4. Draft a reply?",
  command: "Draft a reply to Maya's note",
  reason: "Studio measured Glass Harbor Mix v5.wav against the file it published as v4, around Maya's note at 1:12.",
  at: 1_000_000, expiresAt: 1_000_000 + 600_000,
};
const followupId = companionHintId('p1', followup.id, followup.at);
const expiresAt = new Date(followup.expiresAt).toISOString();
const input = { projectId: 'p1', projectName: 'Glass Harbor' };
const deps = (answer: unknown, overrides: Partial<CurrentHintDeps> = {}): CurrentHintDeps => ({
  read: async () => answer,
  now: () => 0,
  matchIntent: async text => matchAgentIntent(text),
  current: () => true,
  ...overrides,
});

describe('current_hint', () => {
  it('returns the composer hint with an opaque id, its event, and a command that names the project', async () => {
    const result = await currentHint(deps({ hints: [followup] }), input);
    expect(result).toEqual({
      summary: followup.text,
      evidence: [followup.reason],
      next: ["Draft a reply to Maya's note on Glass Harbor"],
      hint: { id: followupId, event: 'followup_insight', expiresAt },
    });
    expect((result as { hint: { id: string } }).hint.id).toMatch(/^hint_[0-9a-f]{16}$/);
    // The id hides the composer id, which carries a checksum prefix (or, for a bounce, a path).
    expect(JSON.stringify(result)).not.toMatch(/bbbbbbbbbbbb|\/Users\//);
  });

  it('keeps the same id while the hint is the same, and a different one for another hint, project or event', () => {
    expect(companionHintId('p1', followup.id, 5)).toBe(companionHintId('p1', followup.id, 5));
    expect(companionHintId('p1', followup.id, 5)).not.toBe(companionHintId('p2', followup.id, 5));
    expect(companionHintId('p1', `bounce:${PATH}`, 5)).not.toBe(companionHintId('p1', followup.id, 5));
    // A re-bounce over the same file name an hour later: same composer id, a later event, a new companion id.
    expect(companionHintId('p1', `bounce:${PATH}`, 1_000_000)).not.toBe(companionHintId('p1', `bounce:${PATH}`, 1_000_000 + 3_600_000));
  });

  it('says so honestly when there is no hint', async () => {
    const result = await currentHint(deps({ hints: [] }), input);
    expect(result).toEqual({ summary: expect.stringMatching(/^No hint for Glass Harbor right now\. /), evidence: [], next: [] });
    expect('hint' in result).toBe(false);
  });

  it('says the hints were dismissed in Studio when the window reports that, and remembers only a hint it returns', async () => {
    const remember = vi.fn();
    expect(await currentHint(deps({ hints: [], dismissedBy: 'desktop' }, { remember }), input)).toEqual({
      summary: 'No hint for Glass Harbor right now: the ones Studio has were dismissed or answered in Wavi Studio.', evidence: [], next: [] });
    // Slice 29 audit L2: a dismissal made in the companion is not credited to Wavi Studio.
    expect(await currentHint(deps({ hints: [], dismissedBy: 'companion' }, { remember }), input)).toMatchObject({
      summary: 'No hint for Glass Harbor right now: the ones Studio has were dismissed in the Wavi Agent companion.' });
    expect(await currentHint(deps({ hints: [], dismissedBy: 'both' }, { remember }), input)).toMatchObject({
      summary: 'No hint for Glass Harbor right now: the ones Studio has were dismissed, in Wavi Studio or the Wavi Agent companion.' });
    // Anything else is no claim about dismissals at all.
    expect(await currentHint(deps({ hints: [], dismissedBy: 'phone' }, { remember }), input)).toMatchObject({ summary: expect.stringMatching(/^No hint for Glass Harbor right now\. Studio offers/) });
    expect(await currentHint(deps({ hints: [followup] }, { remember }), { ...input, dismissed: new Set([followupId]) })).toMatchObject({ summary: expect.stringMatching(/^No other hint/) });
    expect(remember).not.toHaveBeenCalled();
    await currentHint(deps({ hints: [followup] }, { remember }), input);
    expect(remember).toHaveBeenCalledWith(followupId, { composerId: followup.id, at: followup.at, expiresAt: followup.expiresAt });
  });

  it('scopes the composer commands to the project, through the matcher', async () => {
    const scoped = async (command: string) => ((await currentHint(deps({ hints: [{ ...followup, id: 'x:1', event: 'bounce_detected', command }] }), input)) as { next: string[] }).next;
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
    const odd = await currentHint(deps({ hints: [followup] }), { projectId: 'p1', projectName: 'The \u201cMix\u201d' });
    expect((odd as { next: string[] }).next).toEqual([]);
    const noMatcher = await currentHint(deps({ hints: [followup] }, { matchIntent: undefined }), input);
    expect((noMatcher as { next: string[] }).next).toEqual([]);
    const throwing = await currentHint(deps({ hints: [followup] }, { matchIntent: async () => { throw new Error('no window'); } }), input);
    expect((throwing as { next: string[]; summary: string }).next).toEqual([]);
    expect(await currentHint(deps({ hints: [{ ...followup, command: null }] }), input)).toMatchObject({ next: [] });
  });

  it('refuses anything that is not exactly a hint for this project', async () => {
    const refused = async (answer: unknown) => (await currentHint(deps(answer), input) as { status?: string }).status;
    expect(await refused(null)).toBe('unavailable');
    expect(await refused({})).toBe('unavailable');
    expect(await refused({ hint: followup })).toBe('unavailable');
    expect(await refused({ hints: [followup, followup] })).toBe('unavailable');
    expect(await refused({ hints: [{ ...followup, projectId: 'p2' }] })).toBe('unavailable');
    expect(await refused({ hints: [{ ...followup, event: 'copilot_tool' }] })).toBe('unavailable');
    expect(await refused({ hints: [{ ...followup, text: '' }] })).toBe('unavailable');
    expect(await refused({ hints: [{ ...followup, text: '\u200b\u202e' }] })).toBe('unavailable');
    expect(await refused({ hints: [{ ...followup, text: 'x'.repeat(601) }] })).toBe('unavailable');
    expect(await refused({ hints: [{ ...followup, command: 5 }] })).toBe('unavailable');
    expect(await refused({ hints: [{ ...followup, at: undefined }] })).toBe('unavailable');
    expect(await refused({ hints: [{ ...followup, expiresAt: followup.at }] })).toBe('unavailable');
    expect(await refused({ hints: [{ ...followup, expiresAt: followup.at + 11 * 60_000 }] })).toBe('unavailable');
    expect(await refused({ hints: ['followup'] })).toBe('unavailable');
  });

  it('never shows a path or file URL: the hint is not shown, as a verified no-hint, and a reason with one is left out', async () => {
    const notShown = { summary: 'Studio has a hint for Glass Harbor, but it names a file by its full path, so it is not shown here.', evidence: [], next: [] };
    for (const where of [PATH, 'C:\\Music\\a.wav', 'C:/Music/a.wav', `file://${PATH}`, 'file:/Users/sam/a.wav', 'smb://nas/share/a.wav',
      '~/Music/a.wav', '/Volumes/Drive/a.wav', '/home/sam/a.wav', '\\\\nas\\share\\a.wav', `(${PATH})`, '/\u200bUsers/sam/a.wav']) {
      expect(await currentHint(deps({ hints: [{ ...followup, text: `New bounce: ${where}. Check it?` }] }), input), where).toEqual(notShown);
    }
    expect(await currentHint(deps({ hints: [{ ...followup, reason: `Studio saw ${PATH} land.` }] }), input)).toMatchObject({ evidence: [] });
    // A slash in a collaborator's note or a format is not a path.
    for (const fine of ['Maya left a note on Glass Harbor: 1:12 \u201cvocal too loud in the /verse\u201d. Play 1:12?', 'Bounce at 48k/24bit, WAV / MP3.', 'Mix v5 and/or v6 at 1:12/2:30.']) {
      expect(await currentHint(deps({ hints: [{ ...followup, text: fine }] }), input), fine).toMatchObject({ summary: fine, hint: { id: followupId } });
    }
  });

  it('removes control, bidi and zero-width characters from the text and reason, and offers no command with one', async () => {
    const result = await currentHint(deps({ hints: [{ ...followup, text: 'Glass\u202e Harbor\u0000 Mix\u001b v5\tready\u200b.', reason: 'Measured\u2066 here.' }] }), input);
    expect(result).toMatchObject({ summary: 'Glass Harbor Mix v5 ready.', evidence: ['Measured here.'] });
    for (const command of ["Draft a reply to Maya's\tnote", "Draft a reply to Maya\u202e's note", "Draft a reply to Maya's note\u200b", "Draft a reply to Maya's note\u0000"]) {
      expect(await currentHint(deps({ hints: [{ ...followup, command }] }), input), JSON.stringify(command)).toMatchObject({ next: [] });
    }
  });

  it('skips the hints the companion dismissed and returns the next one the composer would show', async () => {
    const bounce = { ...followup, id: `bounce:${PATH}`, event: 'bounce_detected', text: 'New bounce in Glass Harbor: Glass Harbor Mix v5.wav, clipping. Details?',
      command: 'Check the latest mix', at: 999_000, expiresAt: 999_000 + 600_000 };
    const bounceId = companionHintId('p1', bounce.id, bounce.at);
    const depths: number[] = [];
    const read = async (depth: number) => { depths.push(depth); return { hints: [bounce, followup].slice(0, depth) }; };
    // Nothing dismissed: the top hint, asking for one.
    expect(await currentHint(deps(null, { read }), input)).toMatchObject({ hint: { id: bounceId, event: 'bounce_detected' } });
    // The bounce hint dismissed: the follow-up, with its project-scoped command.
    expect(await currentHint(deps(null, { read }), { ...input, dismissed: new Set([bounceId]) })).toEqual({
      summary: followup.text, evidence: [followup.reason], next: ["Draft a reply to Maya's note on Glass Harbor"],
      hint: { id: followupId, event: 'followup_insight', expiresAt },
    });
    // Both dismissed: Studio says so, with no hint.
    expect(await currentHint(deps(null, { read }), { ...input, dismissed: new Set([bounceId, followupId]) }))
      .toEqual({ summary: 'No other hint for Glass Harbor right now: you dismissed the ones Studio has.', evidence: [], next: [] });
    expect(depths).toEqual([1, 2, 3]);
    // A dismissal of an older event with the same composer id does not hide a re-bounce.
    const oldBounceId = companionHintId('p1', bounce.id, bounce.at - 3_600_000);
    expect(await currentHint(deps(null, { read }), { ...input, dismissed: new Set([oldBounceId]) })).toMatchObject({ hint: { id: bounceId } });
  });

  it('reads the dismissed argument as at most 20 well formed ids, and the schema refuses anything else', () => {
    const ids = Array.from({ length: 21 }, (_, index) => `hint_${index.toString(16).padStart(16, '0')}`);
    expect([...parseDismissed(ids.slice(0, 3).join(','))]).toEqual(ids.slice(0, 3));
    expect(parseDismissed(ids.join(',')).size).toBe(20);
    expect([...parseDismissed('hint_x,../a,hint_0000000000000001')]).toEqual(['hint_0000000000000001']);
    expect(parseDismissed(undefined).size).toBe(0);
    const schema = new RegExp(DISMISSED_PATTERN);
    expect(schema.test(ids.slice(0, 20).join(','))).toBe(true);
    expect(schema.test(ids.join(','))).toBe(false);
    expect(schema.test(`${ids[0]},`)).toBe(false);
    expect(schema.test(`${ids[0]} ,${ids[1]}`)).toBe(false);
    expect(schema.test('hint_000000000000000G')).toBe(false);
  });

  it('fits within the companion timeout: a slow matcher drops the command, not the hint', async () => {
    let clock = 0;
    const slowMatcher = (text: string) => new Promise<unknown>(resolve => setTimeout(() => resolve(matchAgentIntent(text)), 50));
    const result = await currentHint(deps({ hints: [followup] }, { matchIntent: slowMatcher, now: () => clock, budgetMs: 20 }), input);
    expect(result).toMatchObject({ summary: followup.text, next: [], hint: { id: followupId } });
    // Out of budget before the matcher is asked: no command either.
    clock = 0;
    const late = await currentHint(deps({ hints: [followup] }, { read: async () => { clock = CURRENT_HINT_BUDGET_MS; return { hints: [followup] }; }, now: () => clock }), input);
    expect(late).toMatchObject({ next: [], hint: { id: followupId } });
    expect(CURRENT_HINT_BUDGET_MS).toBeLessThan(8000);
  });

  it('is unavailable when the window does not answer or the session changes', async () => {
    expect(await currentHint(deps(null, { read: async () => { throw new Error('No Studio window'); } }), input))
      .toMatchObject({ status: 'unavailable', reason: expect.stringMatching(/window did not answer/) });
    expect(await currentHint(deps({ hints: [followup] }, { current: () => false }), input)).toMatchObject({ status: 'unavailable' });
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
    const result = await executor(async (projectId, projectName) => { asked.push(`${projectId}:${projectName}`); return { hints: [followup] }; })
      ('current_hint', { projectId: 'p1' });
    expect(asked).toEqual(['p1:Glass Harbor']);
    expect(result).toEqual({ status: 'verified', receipt: {
      tool: 'current_hint', projectId: 'p1', summary: followup.text, evidence: [followup.reason],
      nextCommands: ["Draft a reply to Maya's note on Glass Harbor"], hint: { id: followupId, event: 'followup_insight', expiresAt },
    } });
  });

  it('passes the companion dismissals to the check and asks the window for one more hint than it dismissed', async () => {
    const depths: number[] = [];
    const result = await executor(async (_projectId, _projectName, depth) => { depths.push(depth); return { hints: [followup, { ...followup, id: 'followup:p1:c2:cccccccccccc' }].slice(0, depth) }; })
      ('current_hint', { projectId: 'p1', dismissed: followupId });
    expect(depths).toEqual([2]);
    expect(result).toMatchObject({ status: 'verified', receipt: { hint: { id: companionHintId('p1', 'followup:p1:c2:cccccccccccc', followup.at) } } });
  });

  it('has no hint field and no next commands when there is nothing to say', async () => {
    const result = await executor(async () => ({ hints: [] }))('current_hint', { projectId: 'p1' });
    expect(result).toEqual({ status: 'verified', receipt: { tool: 'current_hint', projectId: 'p1', summary: expect.stringMatching(/^No hint for Glass Harbor/), evidence: [] } });
  });

  it('refuses the phone, an unknown project, and a Studio without the window reader', async () => {
    expect(await executor(async () => ({ hints: [followup] }))('current_hint', { projectId: 'p1' }, { remote: true })).toMatchObject({ status: 'denied' });
    expect(await executor(async () => ({ hints: [followup] }))('current_hint', { projectId: 'p9' })).toMatchObject({ status: 'not_found' });
    expect(await executor()('current_hint', { projectId: 'p1' })).toMatchObject({ status: 'unavailable', reason: 'Studio’s hints are unavailable.' });
  });
});
